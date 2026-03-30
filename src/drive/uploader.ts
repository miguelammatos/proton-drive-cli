import * as path from 'path';
import * as fs from 'fs/promises';
import * as openpgp from 'openpgp';
import * as mime from 'mime-types';
import { DriveApiClient } from '../api/drive';
import { CryptoService } from '../crypto';
import { DriveCryptoService } from '../crypto/drive-crypto';
import { FileChunker } from './chunker';
import { BlockEncryptor } from './blockEncryptor';
import { FileMetadataCreator } from './fileMetadata';
import {
  UploadOptions,
  UploadResult,
  FileBlock,
  MAX_PARALLEL_BLOCKS,
} from '../types/upload';
import { DecryptedNodeContext } from '../types/crypto';
import { verboseLog } from '../utils/output';

export interface UploadContext {
  parentNodeContext: DecryptedNodeContext;
  volumeId: string;
  shareId: string;
  parentLinkId: string;
}

export class FileUploader {
  private chunker: FileChunker;
  private encryptor: BlockEncryptor;
  private metadataCreator: FileMetadataCreator;

  constructor(
    private driveApi: DriveApiClient,
    private crypto: CryptoService,
    private driveCrypto: DriveCryptoService
  ) {
    this.chunker = new FileChunker();
    this.encryptor = new BlockEncryptor(crypto);
    this.metadataCreator = new FileMetadataCreator(crypto);
  }

  /**
   * Upload a file
   * @param filePath - Path to the file to upload
   * @param uploadContext - Upload context with volume/share IDs
   * @param onProgress - Progress callback
   * @param fileName - Override filename
   * @param batchSize - Number of blocks per batch (default: 50, use smaller for unstable connections)
   */
  async uploadFile(
    filePath: string,
    uploadContext: UploadContext,
    onProgress?: (uploaded: number, total: number) => void,
    fileName?: string,
    batchSize: number = 50
  ): Promise<UploadResult> {
    verboseLog(`[Upload] Starting upload for: ${filePath}`);
    verboseLog(`[Upload] Context: volumeId=${uploadContext.volumeId}, shareId=${uploadContext.shareId}`);

    // Setup global error handlers for diagnostics
    const handleUncaught = (err: Error) => {
      console.error('[FATAL] Uncaught exception during upload:', err.message);
      console.error(err.stack);
      process.exit(99);
    };
    const handleUnhandled = (reason: any) => {
      console.error('[FATAL] Unhandled promise rejection during upload:', reason);
      if (reason?.stack) console.error(reason.stack);
      process.exit(98);
    };
    process.on('uncaughtException', handleUncaught);
    process.on('unhandledRejection', handleUnhandled);

    // Validate file exists
    try {
      await fs.access(filePath);
    } catch {
      throw new Error(`File not found: ${filePath}`);
    }

    try {

    // Use provided fileName or extract from filePath
    const actualFileName = fileName || path.basename(filePath);
    const fileSize = await this.chunker.getFileSize(filePath);
    const blockCount = this.chunker.calculateBlockCount(fileSize);

    verboseLog(
      `\nUploading: ${actualFileName} (${this.formatSize(fileSize)}, ${blockCount} block${blockCount > 1 ? 's' : ''})`
    );

    // Get signing key and address email
    verboseLog('[Upload] Step 0: Getting address info...');
    const addressId = this.driveCrypto.getPrimaryAddressId();
    if (!addressId) {
      throw new Error('No address ID available');
    }

    const addressEmail = this.driveCrypto.getPrimaryAddressEmail();
    if (!addressEmail) {
      throw new Error('No address email available');
    }

    const signingKey = this.driveCrypto.getSigningKey(addressId);
    verboseLog('[Upload] Step 0: Got address info OK');

    // Step 1: Generate node passphrase
    verboseLog('[Upload] Step 1: Generating node passphrase...');
    const nodePassphrase = this.metadataCreator.generateNodePassphrase();
    verboseLog('[Upload] Step 1: Done');

    // Step 2: Generate node key pair (private key encrypted with passphrase)
    verboseLog('[Upload] Step 2: Generating key pair...');
    const nodeKeyPair = await this.crypto.generateKeyPair(
      `file-${actualFileName}`,
      nodePassphrase
    );
    verboseLog('[Upload] Step 2: Done');

    // The NodeKey is the encrypted private key (for storage in the API)
    const nodeKey = nodeKeyPair.encryptedPrivateKeyArmored;

    // Use the DECRYPTED private key for all cryptographic operations
    const nodePrivateKey = nodeKeyPair.decryptedPrivateKey;

    // Step 3: Generate content session key (using the decrypted private key)
    verboseLog('[Upload] Step 3: Generating session key...');
    const contentSessionKey = await this.crypto.generateSessionKeyForKey(
      nodePrivateKey
    );
    verboseLog('[Upload] Step 3: Done');

    // Step 4: Encrypt file name with parent's key
    verboseLog('[Upload] Step 4: Encrypting file name...');
    const encryptedName = await this.metadataCreator.encryptFileName(
      actualFileName,
      uploadContext.parentNodeContext.nodeKey
    );

    const nameHash = this.metadataCreator.generateNameHash(
      uploadContext.parentLinkId,
      actualFileName
    );
    verboseLog('[Upload] Step 4: Done');

    // Step 5: Encrypt node passphrase with parent's key
    verboseLog('[Upload] Step 5: Encrypting node passphrase...');
    const encryptedNodePassphrase = await this.metadataCreator.encryptNodePassphrase(
      nodePassphrase,
      uploadContext.parentNodeContext.nodeKey
    );

    // Sign the node passphrase
    const nodePassphraseSignature = await this.metadataCreator.signText(
      nodePassphrase,
      signingKey
    );
    verboseLog('[Upload] Step 5: Done');

    // Step 6: Encrypt content session key with the SAME decrypted private key
    // OpenPGP will internally extract the public key from it
    verboseLog('[Upload] Step 6: Encrypting session key...');
    const { keyPacket: contentKeyPacket } = await this.crypto.encryptSessionKey(
      contentSessionKey,
      [nodePrivateKey]
    );
    verboseLog('[Upload] Step 6: Done');

    // Sign the session key DATA, not the key packet
    verboseLog('[Upload] Step 6b: Signing session key...');
    const contentKeyPacketSignature = await this.metadataCreator.signData(
      contentSessionKey.data,
      nodePrivateKey  // Sign with node key
    );
    verboseLog('[Upload] Step 6b: Done');

    // Step 7: Detect MIME type from file extension (use actualFileName for better detection)
    const mimeType = mime.lookup(actualFileName) || 'application/octet-stream';
    verboseLog(`[Upload] Step 7: MIME type: ${mimeType}`);

    // Step 8: Create file metadata on server
    verboseLog('[Upload] Step 8: Creating file metadata on server...');
    const createFileResponse = await this.driveApi.createFile(uploadContext.shareId, {
      ParentLinkID: uploadContext.parentLinkId,
      Name: encryptedName,
      Hash: nameHash,
      MIMEType: mimeType,
      NodeKey: nodeKey,
      NodePassphrase: encryptedNodePassphrase,
      NodePassphraseSignature: nodePassphraseSignature,
      SignatureAddress: addressEmail,
      ContentKeyPacket: Buffer.from(contentKeyPacket).toString('base64'),
      ContentKeyPacketSignature: contentKeyPacketSignature,
    });

    const fileId = createFileResponse.File.ID;
    const revisionId = createFileResponse.File.RevisionID;

    verboseLog(`✓ File created (ID: ${fileId})`);

    // Step 9: Get verification data FIRST (needed for all blocks)
    verboseLog('[Upload] Step 9: Getting verification data...');
    const verificationData = await this.driveApi.getVerificationData(
      uploadContext.volumeId,
      fileId,
      revisionId
    );
    const verificationCode = Buffer.from(verificationData.VerificationCode, 'base64');
    verboseLog('[Upload] Step 9: Done');

    // Step 10: Process blocks in batches to avoid memory exhaustion
    // For large files (12GB = 3000+ blocks), loading all into memory causes OOM crash
    // Use smaller batch sizes for unstable connections (e.g., 10-20)
    const BATCH_SIZE = batchSize;
    const manifestHashes: Uint8Array[] = []; // Keep only hashes for manifest
    let uploadedBytes = 0;
    let blockIndex = 0;
    let totalBlocks = blockCount;

    verboseLog(`[Upload] Step 10: Processing ${totalBlocks} blocks in batches of ${BATCH_SIZE}...`);

    // Process file in batches
    let currentBatch: FileBlock[] = [];

    for await (const block of this.chunker.chunkFile(filePath)) {
      currentBatch.push(block);

      // When batch is full, process it
      if (currentBatch.length >= BATCH_SIZE) {
        await this.processBatch(
          currentBatch,
          contentSessionKey,
          nodePrivateKey,
          signingKey,
          verificationCode,
          uploadContext,
          fileId,
          revisionId,
          addressId,
          manifestHashes,
          (batchUploaded) => {
            uploadedBytes += batchUploaded;
            if (onProgress) {
              onProgress(uploadedBytes, fileSize);
            }
          },
          blockIndex,
          totalBlocks
        );
        blockIndex += currentBatch.length;
        currentBatch = []; // Free memory

        // Force garbage collection hint (not guaranteed but helps)
        if (global.gc) {
          global.gc();
        }
      }
    }

    // Process remaining blocks
    if (currentBatch.length > 0) {
      await this.processBatch(
        currentBatch,
        contentSessionKey,
        nodePrivateKey,
        signingKey,
        verificationCode,
        uploadContext,
        fileId,
        revisionId,
        addressId,
        manifestHashes,
        (batchUploaded) => {
          uploadedBytes += batchUploaded;
          if (onProgress) {
            onProgress(uploadedBytes, fileSize);
          }
        },
        blockIndex,
        totalBlocks
      );
    }

    verboseLog('✓ All blocks uploaded');

    // Step 11: Generate and sign the manifest from collected hashes
    verboseLog('[Upload] Step 11: Finalizing upload...');
    const manifestData = Buffer.concat(manifestHashes);
    const manifestSignature = await this.metadataCreator.signData(
      manifestData,
      signingKey  // Sign with address key (SDK: nodeRevisionDraftKeys.signatureAddress.addressKey)
    );

    // Step 15: Finalize the revision
    await this.driveApi.finalizeRevision(
      uploadContext.volumeId,
      fileId,
      revisionId,
      manifestSignature,
      addressEmail
    );

    verboseLog('✓ Upload complete!\n');

    // Cleanup error handlers
    process.removeListener('uncaughtException', handleUncaught);
    process.removeListener('unhandledRejection', handleUnhandled);

    return {
      fileId,
      revisionId,
      size: fileSize,
      uploadedBlocks: blockCount,
    };
    } catch (error) {
      // Cleanup error handlers
      process.removeListener('uncaughtException', handleUncaught);
      process.removeListener('unhandledRejection', handleUnhandled);

      verboseLog(`[Upload] Error during upload: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof Error && error.stack) {
        verboseLog(`[Upload] Stack trace: ${error.stack}`);
      }
      throw error;
    }
  }

  /**
   * Check if an error is a retryable network error
   */
  private isRetryableError(error: any): boolean {
    const RETRYABLE_STATUS_CODES = [502, 503, 504, 408, 429, 500];
    const RETRYABLE_ERROR_CODES = [
      'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE', 'ENOTFOUND',
      'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPROTO', 'ECONNREFUSED'
    ];

    const statusCode = error.response?.status;
    const errorCode = error.code;

    return (statusCode && RETRYABLE_STATUS_CODES.includes(statusCode)) ||
           (errorCode && RETRYABLE_ERROR_CODES.includes(errorCode));
  }

  /**
   * Process a batch of blocks: encrypt, get upload links, upload, and free memory
   * This prevents OOM for large files by not holding all blocks in memory
   * Includes batch-level retry for transient network errors
   */
  private async processBatch(
    blocks: FileBlock[],
    contentSessionKey: any,
    nodePrivateKey: any,
    signingKey: any,
    verificationCode: Uint8Array,
    uploadContext: UploadContext,
    fileId: string,
    revisionId: string,
    addressId: string,
    manifestHashes: Uint8Array[],
    onBatchProgress: (bytes: number) => void,
    startIndex: number,
    totalBlocks: number,
    maxBatchRetries: number = 3
  ): Promise<void> {
    const batchStart = startIndex + 1;
    const batchEnd = startIndex + blocks.length;

    for (let batchAttempt = 1; batchAttempt <= maxBatchRetries; batchAttempt++) {
      try {
        await this.processBatchInternal(
          blocks, contentSessionKey, nodePrivateKey, signingKey,
          verificationCode, uploadContext, fileId, revisionId, addressId,
          manifestHashes, onBatchProgress, startIndex, totalBlocks
        );
        return; // Success
      } catch (error: any) {
        if (this.isRetryableError(error) && batchAttempt < maxBatchRetries) {
          const delay = Math.min(5000 * batchAttempt, 30000); // 5s, 10s, 15s... max 30s
          console.log(`  ⚠ Batch ${batchStart}-${batchEnd} failed (${error.code || error.message}), retrying entire batch in ${delay / 1000}s (attempt ${batchAttempt}/${maxBatchRetries})...`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Internal batch processing logic
   */
  private async processBatchInternal(
    blocks: FileBlock[],
    contentSessionKey: any,
    nodePrivateKey: any,
    signingKey: any,
    verificationCode: Uint8Array,
    uploadContext: UploadContext,
    fileId: string,
    revisionId: string,
    addressId: string,
    manifestHashes: Uint8Array[],
    onBatchProgress: (bytes: number) => void,
    startIndex: number,
    totalBlocks: number
  ): Promise<void> {
    const batchStart = startIndex + 1;
    const batchEnd = startIndex + blocks.length;
    verboseLog(`  Processing batch: blocks ${batchStart}-${batchEnd} of ${totalBlocks}`);

    // Encrypt blocks in this batch
    const encryptedBlocks = await this.encryptor.encryptBlocks(
      blocks,
      contentSessionKey,
      nodePrivateKey,
      signingKey,
      MAX_PARALLEL_BLOCKS
    );

    // Compute verification tokens and build block list for API
    const blocksWithTokens = encryptedBlocks.map((block) => {
      const verificationToken = this.crypto.computeVerificationToken(
        verificationCode,
        block.encryptedData!
      );
      return {
        ...block,
        verificationToken,
      };
    });

    // Store hashes for manifest (these are small - just 32 bytes each)
    for (const block of blocksWithTokens) {
      manifestHashes.push(Buffer.from(block.hash, 'hex'));
    }

    // Get upload links for this batch
    const blockList = blocksWithTokens.map((block) => ({
      Index: block.index,
      Hash: Buffer.from(block.hash, 'hex').toString('base64'),
      EncSignature: block.encryptedSignature!,
      Size: block.encryptedData!.length,
      Verifier: {
        Token: Buffer.from(block.verificationToken).toString('base64'),
      },
    }));

    const blockLinks = await this.driveApi.createBlockLinks(
      uploadContext.volumeId,
      uploadContext.shareId,
      fileId,
      revisionId,
      addressId,
      blockList
    );

    if (!blockLinks || !blockLinks.UploadLinks) {
      throw new Error(`Invalid block links response for batch ${batchStart}-${batchEnd}`);
    }

    // Upload blocks in this batch
    for (const block of blocksWithTokens) {
      const blockLink = blockLinks.UploadLinks.find((b) => b.Index === block.index);

      if (!blockLink) {
        throw new Error(`No upload URL for block ${block.index}`);
      }

      await this.driveApi.uploadBlock(
        blockLink.URL,
        blockLink.Token,
        block.encryptedData!
      );

      onBatchProgress(block.size);

      // Clear encrypted data immediately after upload to free memory
      block.encryptedData = undefined;
    }

    verboseLog(`  ✓ Batch ${batchStart}-${batchEnd} uploaded`);
  }

  /**
   * Create manifest data for signing (legacy method, kept for compatibility)
   * Format: concatenation of all block hashes (as raw bytes)
   * SDK: mergeUint8Arrays(hashes) where hashes are Uint8Array
   */
  private createManifest(blocks: FileBlock[]): Uint8Array {
    // Sort blocks by index
    const sortedBlocks = blocks.sort((a, b) => a.index - b.index);

    // Convert hex hashes to binary and concatenate
    const binaryHashes = sortedBlocks.map((block) => {
      // Convert hex string to Uint8Array
      return Buffer.from(block.hash, 'hex');
    });

    // Concatenate all hashes
    return Buffer.concat(binaryHashes);
  }

  /**
   * Format bytes to human-readable size
   */
  private formatSize(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let size = bytes;
    let unitIndex = 0;

    while (size >= 1024 && unitIndex < units.length - 1) {
      size /= 1024;
      unitIndex++;
    }

    return `${size.toFixed(2)} ${units[unitIndex]}`;
  }
}
