import axios, { AxiosInstance, AxiosError, InternalAxiosRequestConfig } from 'axios';
import {
  Volume,
  VolumesResponse,
  Share,
  SharesResponse,
  Link,
  ChildrenResponse,
  LinkResponse,
  CreateFolderRequest,
  CreateFolderResponse,
  CreateFileRequest,
  CreateFileResponse,
} from '../types/drive';
import { RevisionResponse } from '../types/download';
import { SessionManager } from '../auth/session';
import { SessionCredentials } from '../types/auth';
import { verboseLog } from '../utils/output';
import { AuthService } from '../auth';

// How old (in seconds) the access token can be before we proactively refresh.
// Proton access tokens typically last ~24 hours.
//
// IMPORTANT: We set this to 23 hours (not shorter) because:
// - The /auth/v4/refresh endpoint returns tokens with LIMITED scopes
// - Refreshed tokens do NOT include Drive-specific scopes from original login
// - Refreshing too early causes "9101: insufficient scope" errors
// - We only refresh when absolutely necessary (near expiration)
// - For actual expiration (401), the response interceptor handles re-login prompt
const TOKEN_MAX_AGE_SECONDS = 23 * 60 * 60; // 23 hours

/**
 * Drive API client for Proton Drive operations
 * Handles authenticated requests to the Drive API
 */
export class DriveApiClient {
  private client: AxiosInstance;
  private baseUrl: string;
  private isRefreshing: boolean = false;
  private refreshPromise: Promise<void> | null = null;
  // In-memory cache of session to avoid reading disk on every request
  private cachedSession: SessionCredentials | null = null;

  constructor(baseUrl: string = 'https://drive-api.proton.me') {
    this.baseUrl = baseUrl;
    this.client = axios.create({
      baseURL: baseUrl,
      timeout: 30000,
      headers: {
        'Content-Type': 'application/json',
        'x-pm-appversion': 'web-drive@5.2.0',
      },
    });

    // Add request interceptor to include auth token and check expiration
    this.client.interceptors.request.use(
      async (config) => {
        // Use cached session if available, otherwise load from disk
        let session = this.cachedSession || await SessionManager.loadSession();
        if (!session) {
          throw new Error('No valid session. Please login first.');
        }
        this.cachedSession = session;

        // Proactively refresh if the token is old (timestamp-based, doesn't rely on JWT decode)
        if (this.isTokenOld(session)) {
          verboseLog('[Token Refresh] Access token is old, refreshing proactively...');
          await this.ensureTokenRefreshed();

          // Reload from cache (refreshAccessToken updates the cache)
          session = this.cachedSession;
          if (!session) {
            throw new Error('Session lost during token refresh');
          }
        }

        config.headers['Authorization'] = `Bearer ${session.accessToken}`;
        config.headers['x-pm-uid'] = session.uid;
        return config;
      },
      (error) => {
        return Promise.reject(error);
      }
    );

    // Add response interceptor for error handling and token refresh
    this.client.interceptors.response.use(
      (response) => response,
      async (error: AxiosError) => {
        const originalRequest = error.config as InternalAxiosRequestConfig & { _retry?: boolean; _reauth?: boolean };

        if (error.response) {
          const { status, data } = error.response;

          // Handle 401 Unauthorized - try to refresh token
          if (status === 401 && !originalRequest._retry) {
            // Mark this request as already retried to prevent infinite loops
            originalRequest._retry = true;

            try {
              await this.ensureTokenRefreshed();

              // Retry the original request with updated token
              const session = this.cachedSession;
              if (session) {
                originalRequest.headers['Authorization'] = `Bearer ${session.accessToken}`;
                originalRequest.headers['x-pm-uid'] = session.uid;
                return this.client(originalRequest);
              }
            } catch (refreshError) {
              // Token refresh failed - user needs to login again
              this.isRefreshing = false;
              this.refreshPromise = null;
              throw new Error('Session expired and could not be refreshed. Please login again.');
            }
          }

          // Handle scope errors (9101)
          if (data && typeof data === 'object' && 'Code' in data) {
            const apiData = data as { Code?: number; Error?: string };

            if (apiData.Code === 9101 && !originalRequest._reauth) {
              // Insufficient scope - the access token doesn't have Drive permissions
              // This happens when:
              // 1. Token was refreshed and lost Drive-specific scopes
              // 2. Session was created without proper Drive authorization
              //
              // Attempt automatic re-authentication if credentials are stored
              originalRequest._reauth = true;

              try {
                const reauthed = await this.attemptAutoReauth();
                if (reauthed) {
                  // Retry the original request with new token
                  const session = this.cachedSession;
                  if (session) {
                    originalRequest.headers['Authorization'] = `Bearer ${session.accessToken}`;
                    originalRequest.headers['x-pm-uid'] = session.uid;
                    return this.client(originalRequest);
                  }
                }
              } catch (reauthError) {
                verboseLog('[Auto-Reauth] Failed:', reauthError instanceof Error ? reauthError.message : 'Unknown error');
              }

              // Auto-reauth failed or not possible - clear session and throw
              this.cachedSession = null;

              const error = new Error(
                'Session has insufficient permissions (no Drive scope). ' +
                'This typically happens after a token refresh. ' +
                'Please login again using: proton-drive login'
              );
              (error as any).code = 'INSUFFICIENT_SCOPE';
              (error as any).requiresRelogin = true;
              throw error;
            }

            // Handle other API errors
            if ('Error' in data) {
              throw new Error(`API Error (${apiData.Code}): ${apiData.Error}`);
            }
          }
        }
        throw error;
      }
    );
  }

  /**
   * Ensure the token has been refreshed, coordinating concurrent callers.
   * Only one refresh runs at a time; others wait for the same promise.
   */
  private async ensureTokenRefreshed(): Promise<void> {
    if (this.isRefreshing && this.refreshPromise) {
      // Another caller is already refreshing, wait for it
      await this.refreshPromise;
      return;
    }

    this.isRefreshing = true;
    this.refreshPromise = this.refreshAccessToken();
    try {
      await this.refreshPromise;
    } catch (error) {
      verboseLog('[Token Refresh] Refresh failed:', error instanceof Error ? error.message : 'Unknown error');
      throw error;
    } finally {
      this.isRefreshing = false;
      this.refreshPromise = null;
    }
  }

  /**
   * Check if the access token is old enough to warrant proactive refresh.
   * Uses the tokenRefreshedAt timestamp rather than JWT decode, because
   * Proton tokens may not be standard JWTs.
   */
  private isTokenOld(session: SessionCredentials): boolean {
    if (!session.tokenRefreshedAt) {
      // No timestamp stored - this is a legacy session from before this fix.
      // Refresh it to get a fresh token and add the timestamp.
      return true;
    }

    const now = Math.floor(Date.now() / 1000);
    const age = now - session.tokenRefreshedAt;
    return age > TOKEN_MAX_AGE_SECONDS;
  }

  /**
   * Refresh the access token using the refresh token.
   * Called automatically when a 401 error is encountered or when the token is old.
   *
   * IMPORTANT: The x-pm-uid header is required for Proton API session identification.
   * The refresh token is single-use (rotation model) - both tokens change on every refresh.
   */
  private async refreshAccessToken(): Promise<void> {
    // Always reload from disk in case another process updated it
    const currentSession = await SessionManager.loadSession();
    if (!currentSession || !currentSession.refreshToken) {
      throw new Error('No refresh token available');
    }

    try {
      verboseLog(`[Token Refresh] Refreshing token for UID: ${currentSession.uid.substring(0, 8)}...`);

      // Call the auth API to refresh the token
      // CRITICAL: Include x-pm-uid header - Proton requires this for session identification
      const response = await axios.post<{
        AccessToken: string;
        RefreshToken: string;
        Scopes?: string[];
      }>(
        `${this.baseUrl}/auth/v4/refresh`,
        {
          UID: currentSession.uid,
          RefreshToken: currentSession.refreshToken,
          ResponseType: 'token',
          GrantType: 'refresh_token',
          RedirectURI: 'http://proton.me',
        },
        {
          headers: {
            'Content-Type': 'application/json',
            'x-pm-appversion': 'web-drive@5.2.0',
            'x-pm-uid': currentSession.uid,
          },
          timeout: 15000,
        }
      );

      // Log scope information for debugging
      const originalScopes = currentSession.scopes;
      const newScopes = response.data.Scopes;

      verboseLog(`[Token Refresh] Original scopes: ${originalScopes?.join(', ') || 'none'}`);
      verboseLog(`[Token Refresh] New scopes from API: ${newScopes?.join(', ') || 'none (keeping original)'}`);

      // WARNING: Proton's refresh endpoint often returns limited scopes
      // The refreshed token may NOT have Drive-specific permissions!
      if (newScopes && newScopes.length > 0) {
        const hasDriveScope = newScopes.some(s =>
          s.toLowerCase().includes('drive') ||
          s.toLowerCase().includes('full') ||
          s === '*'
        );
        if (!hasDriveScope && originalScopes?.some(s => s.toLowerCase().includes('drive'))) {
          verboseLog(`[Token Refresh] WARNING: Refreshed token may have lost Drive scope!`);
          verboseLog(`[Token Refresh] If you see "insufficient scope" errors, please re-login.`);
        }
      }

      // Update session with new tokens, scopes, and timestamp
      const updatedSession: SessionCredentials = {
        ...currentSession,
        accessToken: response.data.AccessToken,
        refreshToken: response.data.RefreshToken,
        // Use new scopes if provided, otherwise keep existing (for display only - actual scopes are in token)
        scopes: response.data.Scopes || currentSession.scopes,
        tokenRefreshedAt: Math.floor(Date.now() / 1000),
      };

      // Persist to disk and update in-memory cache
      await SessionManager.saveSession(updatedSession);
      this.cachedSession = updatedSession;
      verboseLog(`[Token Refresh] Access token refreshed successfully`);
    } catch (error: any) {
      // Check for error 10013 - invalid refresh token (token already used or expired)
      if (error.response?.data?.Code === 10013) {
        verboseLog('[Token Refresh] Refresh token is invalid (already used or expired). Full re-auth needed.');
        throw new Error('Refresh token is invalid. Please login again using: proton-drive login');
      }
      verboseLog('[Token Refresh] Failed to refresh token:', error instanceof Error ? error.message : 'Unknown error');
      throw error;
    }
  }

  /**
   * Attempt automatic re-authentication using stored credentials.
   * This is used when the session loses Drive scope (e.g., after token refresh).
   * For unattended backup scenarios, this allows the CLI to recover without user intervention.
   *
   * @returns true if re-authentication succeeded, false if not possible
   */
  private async attemptAutoReauth(): Promise<boolean> {
    const currentSession = await SessionManager.loadSession();
    if (!currentSession) {
      verboseLog('[Auto-Reauth] No session found');
      return false;
    }

    // Check if we have stored credentials
    if (!currentSession.username || !currentSession.mailboxPassword) {
      verboseLog('[Auto-Reauth] No stored credentials for automatic re-authentication');
      verboseLog('[Auto-Reauth] Re-login with: proton-drive login');
      return false;
    }

    try {
      console.log('⚡ Session scope expired, automatically re-authenticating...');
      verboseLog(`[Auto-Reauth] Attempting re-login for user: ${currentSession.username}`);

      const authService = new AuthService(this.baseUrl);
      const newSession = await authService.login(
        currentSession.username,
        currentSession.mailboxPassword
      );

      // Update in-memory cache
      this.cachedSession = newSession;

      console.log('✓ Automatic re-authentication successful');
      return true;
    } catch (error: any) {
      // If 2FA or CAPTCHA is required, we can't auto-reauth
      if (error.requiresCaptcha) {
        verboseLog('[Auto-Reauth] CAPTCHA required - cannot auto-reauth');
        console.log('⚠ CAPTCHA required - please login manually: proton-drive login');
        return false;
      }

      if (error.requires2FA) {
        verboseLog('[Auto-Reauth] 2FA required - cannot auto-reauth');
        console.log('⚠ Two-factor authentication required - please login manually: proton-drive login');
        return false;
      }

      verboseLog('[Auto-Reauth] Re-authentication failed:', error.message);
      return false;
    }
  }

  /**
   * Force a proactive token refresh. Call this at the start of CLI commands
   * to ensure the token is fresh before making any drive API calls.
   * This is especially important for backup scripts that may run hours apart.
   */
  async ensureFreshToken(): Promise<void> {
    const session = this.cachedSession || await SessionManager.loadSession();
    if (!session) {
      throw new Error('No valid session. Please login first.');
    }
    this.cachedSession = session;

    if (this.isTokenOld(session)) {
      verboseLog('[Token Refresh] Proactively refreshing stale token at startup...');
      await this.ensureTokenRefreshed();
    }
  }

  /**
   * List all volumes for the authenticated user
   * @returns Array of volumes
   */
  async listVolumes(): Promise<Volume[]> {
    const response = await this.client.get<VolumesResponse>('/drive/volumes');
    return response.data.Volumes;
  }

  /**
   * Get a specific volume by ID
   * @param volumeId - Volume ID
   * @returns Volume details
   */
  async getVolume(volumeId: string): Promise<Volume> {
    const volumes = await this.listVolumes();
    const volume = volumes.find(v => v.VolumeID === volumeId);
    if (!volume) {
      throw new Error(`Volume not found: ${volumeId}`);
    }
    return volume;
  }

  /**
   * List all shares in a volume
   * @param volumeId - Volume ID
   * @returns Array of shares
   */
  async listShares(volumeId: string): Promise<Share[]> {
    const response = await this.client.get<SharesResponse>(
      `/drive/volumes/${volumeId}/shares`
    );
    return response.data.Shares;
  }

  /**
   * Get a specific share by ID (bootstrap endpoint)
   * @param shareId - Share ID
   * @returns Share details with encryption keys
   */
  async getShare(shareId: string): Promise<Share> {
    // Note: The API returns the share object directly in response.data, not wrapped in a Share property
    const response = await this.client.get<Share & { Code: number }>(
      `/drive/shares/${shareId}`
    );
    return response.data as Share;
  }

  /**
   * Get a specific link (file or folder) by ID
   * @param shareId - Share ID
   * @param linkId - Link ID
   * @returns Link details
   */
  async getLink(shareId: string, linkId: string): Promise<Link> {
    const response = await this.client.get<LinkResponse>(
      `/drive/shares/${shareId}/links/${linkId}`
    );
    return response.data.Link;
  }

  /**
   * List children of a folder
   * @param shareId - Share ID
   * @param linkId - Parent folder link ID
   * @param page - Page number (0-indexed)
   * @param pageSize - Number of items per page
   * @returns Array of child links
   */
  async listChildren(
    shareId: string,
    linkId: string,
    page: number = 0,
    pageSize: number = 150
  ): Promise<Link[]> {
    const response = await this.client.get<ChildrenResponse>(
      `/drive/shares/${shareId}/folders/${linkId}/children`,
      {
        params: {
          Page: page,
          PageSize: pageSize,
        },
      }
    );
    return response.data.Links;
  }

  /**
   * Create a new folder
   * @param volumeId - Volume ID
   * @param request - Folder creation request
   * @returns Created folder ID
   */
  async createFolder(volumeId: string, request: CreateFolderRequest): Promise<string> {
    const response = await this.client.post<CreateFolderResponse>(
      `/drive/v2/volumes/${volumeId}/folders`,
      request
    );

    return response.data.Folder.ID;
  }

  /**
   * Create a new file
   * @param shareId - Share ID
   * @param request - File creation request
   * @returns Created file metadata
   */
  async createFile(shareId: string, request: Omit<CreateFileRequest, 'ShareID'>): Promise<CreateFileResponse> {
    const response = await this.client.post<CreateFileResponse>(
      `/drive/shares/${shareId}/files`,
      { ShareID: shareId, ...request }
    );
    return response.data;
  }

  /**
   * Get verification data for a file revision
   * @param volumeId - Volume ID
   * @param fileId - File ID
   * @param revisionId - Revision ID
   * @returns Verification code and content key packet
   */
  async getVerificationData(
    volumeId: string,
    fileId: string,
    revisionId: string
  ): Promise<{
    VerificationCode: string;
    ContentKeyPacket: string;
  }> {
    const response = await this.client.get(
      `/drive/v2/volumes/${volumeId}/links/${fileId}/revisions/${revisionId}/verification`
    );
    return response.data;
  }

  /**
   * Create upload links for file blocks
   * @param volumeId - Volume ID
   * @param shareId - Share ID (not used in URL but needed in request)
   * @param fileId - File ID
   * @param revisionId - Revision ID
   * @param addressId - Address ID
   * @param blockList - List of blocks to upload
   * @returns Upload URLs and tokens for each block
   */
  async createBlockLinks(
    volumeId: string,
    shareId: string,
    fileId: string,
    revisionId: string,
    addressId: string,
    blockList: Array<{
      Index: number;
      Hash: string;
      EncSignature: string;
      Size: number;
      Verifier: {
        Token: string;
      };
    }>,
    maxRetries: number = 3
  ): Promise<{
    UploadLinks: Array<{
      Index: number;
      URL: string;
      Token: string;
      BareURL: string;
    }>;
  }> {
    const RETRYABLE_STATUS_CODES = [502, 503, 504, 408, 429];
    const RETRYABLE_ERROR_CODES = ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN'];

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      try {
        const response = await this.client.post('/drive/blocks', {
          AddressID: addressId,
          VolumeID: volumeId,
          LinkID: fileId,
          RevisionID: revisionId,
          BlockList: blockList,
        });
        return response.data;
      } catch (error: any) {
        lastError = error;

        const statusCode = error.response?.status;
        const errorCode = error.code;

        const isRetryableStatus = statusCode && RETRYABLE_STATUS_CODES.includes(statusCode);
        const isRetryableCode = errorCode && RETRYABLE_ERROR_CODES.includes(errorCode);

        if ((isRetryableStatus || isRetryableCode) && attempt <= maxRetries) {
          const baseDelay = 1000;
          const exponentialDelay = baseDelay * Math.pow(2, attempt - 1);
          const jitter = Math.random() * 1000;
          const delay = Math.min(exponentialDelay + jitter, 30000);

          console.log(`  ⚠ createBlockLinks failed (${statusCode || errorCode}), retrying in ${Math.round(delay / 1000)}s (attempt ${attempt}/${maxRetries + 1})...`);

          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }

        throw error;
      }
    }

    if (lastError) {
      throw lastError;
    }

    throw new Error('Unexpected state in createBlockLinks retry loop');
  }

  /**
   * Upload a block to the provided URL with automatic retry for transient errors
   * Uses a custom approach to catch socket-level errors (EPIPE, etc.) that can
   * bypass normal try/catch blocks.
   *
   * @param url - Upload URL
   * @param token - Upload token
   * @param blockData - Encrypted block data
   * @param maxRetries - Maximum number of retries (default: 5 for large uploads)
   * @returns Upload result
   */
  async uploadBlock(url: string, token: string, blockData: Uint8Array, maxRetries: number = 5): Promise<void> {
    const FormData = require('form-data');
    const https = require('https');

    // Transient error codes that should be retried
    const RETRYABLE_STATUS_CODES = [502, 503, 504, 408, 429, 500];
    const RETRYABLE_ERROR_CODES = [
      'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE', 'ENOTFOUND',
      'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPROTO', 'ECONNREFUSED',
      'ERR_SOCKET_CLOSED', 'ERR_STREAM_DESTROYED'
    ];

    const isRetryable = (error: any): boolean => {
      const statusCode = error.response?.status;
      const errorCode = error.code;
      return (statusCode && RETRYABLE_STATUS_CODES.includes(statusCode)) ||
             (errorCode && RETRYABLE_ERROR_CODES.includes(errorCode)) ||
             (error.message && (error.message.includes('EPIPE') || error.message.includes('socket')));
    };

    // Create a fresh HTTPS agent for each upload to avoid connection reuse issues
    // keepAlive: false ensures we get a fresh connection each time
    const httpsAgent = new https.Agent({
      keepAlive: false,
      timeout: 300000, // 5 minute socket timeout
    });

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      try {
        // Wrap the upload in a Promise that catches both axios errors and stream errors
        await new Promise<void>((resolve, reject) => {
          // Create fresh FormData for each attempt
          const formData = new FormData();
          formData.append('Block', Buffer.from(blockData), { filename: 'blob' });

          // Add error handler to the form-data stream
          formData.on('error', (err: Error) => {
            reject(err);
          });

          axios.post(url, formData, {
            headers: {
              ...formData.getHeaders(),
              'Authorization': `Bearer ${token}`,
            },
            timeout: 300000, // 5 minutes per block
            httpsAgent,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
          })
          .then(() => resolve())
          .catch((err: Error) => reject(err));
        });

        return; // Success - exit the retry loop
      } catch (error: any) {
        lastError = error;

        if (isRetryable(error) && attempt <= maxRetries) {
          // Calculate backoff with jitter: base * 2^attempt + random jitter
          const baseDelay = 2000; // 2 seconds base (longer for stability)
          const exponentialDelay = baseDelay * Math.pow(2, attempt - 1);
          const jitter = Math.random() * 2000; // 0-2 second jitter
          const delay = Math.min(exponentialDelay + jitter, 60000); // Max 60 seconds

          const errorInfo = error.response?.status || error.code || 'unknown';
          console.log(`  ⚠ Block upload failed (${errorInfo}), retrying in ${Math.round(delay / 1000)}s (attempt ${attempt}/${maxRetries + 1})...`);

          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }

        // Non-retryable error or max retries exceeded
        throw error;
      } finally {
        // Destroy the agent to clean up any lingering sockets
        httpsAgent.destroy();
      }
    }

    // Should not reach here, but just in case
    if (lastError) {
      throw lastError;
    }
  }

  /**
   * Finalize file revision after all blocks are uploaded
   * @param volumeId - Volume ID
   * @param fileId - File ID
   * @param revisionId - Revision ID
   * @param manifestSignature - Manifest signature
   * @param signatureAddress - Signature address (email)
   * @param maxRetries - Maximum number of retries (default: 3)
   * @returns Finalized revision
   */
  async finalizeRevision(
    volumeId: string,
    fileId: string,
    revisionId: string,
    manifestSignature: string,
    signatureAddress: string,
    maxRetries: number = 3
  ): Promise<void> {
    const RETRYABLE_STATUS_CODES = [502, 503, 504, 408, 429];
    const RETRYABLE_ERROR_CODES = ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN'];

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      try {
        await this.client.put(
          `/drive/v2/volumes/${volumeId}/files/${fileId}/revisions/${revisionId}`,
          {
            ManifestSignature: manifestSignature,
            SignatureAddress: signatureAddress,
            XAttr: null,
            Photo: null,
          }
        );
        return;
      } catch (error: any) {
        lastError = error;

        const statusCode = error.response?.status;
        const errorCode = error.code;

        const isRetryableStatus = statusCode && RETRYABLE_STATUS_CODES.includes(statusCode);
        const isRetryableCode = errorCode && RETRYABLE_ERROR_CODES.includes(errorCode);

        if ((isRetryableStatus || isRetryableCode) && attempt <= maxRetries) {
          const baseDelay = 1000;
          const exponentialDelay = baseDelay * Math.pow(2, attempt - 1);
          const jitter = Math.random() * 1000;
          const delay = Math.min(exponentialDelay + jitter, 30000);

          console.log(`  ⚠ finalizeRevision failed (${statusCode || errorCode}), retrying in ${Math.round(delay / 1000)}s (attempt ${attempt}/${maxRetries + 1})...`);

          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }

        throw error;
      }
    }

    if (lastError) {
      throw lastError;
    }
  }

  /**
   * Delete a link (file or folder)
   * @param shareId - Share ID
   * @param linkId - Link ID to delete
   */
  async deleteLink(shareId: string, linkId: string): Promise<void> {
    await this.client.delete(`/drive/shares/${shareId}/links/${linkId}`);
  }

  /**
   * Move a link to trash
   * @param shareId - Share ID
   * @param linkId - Link ID to trash
   */
  async trashLink(shareId: string, linkId: string): Promise<void> {
    await this.client.post(`/drive/shares/${shareId}/links/${linkId}/trash`);
  }

  /**
   * Restore a link from trash
   * @param shareId - Share ID
   * @param linkId - Link ID to restore
   */
  async restoreLink(shareId: string, linkId: string): Promise<void> {
    await this.client.put(`/drive/shares/${shareId}/links/${linkId}/restore`);
  }

  /**
   * Rename a link
   * @param shareId - Share ID
   * @param linkId - Link ID
   * @param name - New encrypted name
   * @param hash - Hash of decrypted name
   * @param signatureAddress - Signature address
   */
  async renameLink(
    shareId: string,
    linkId: string,
    name: string,
    hash: string,
    signatureAddress: string
  ): Promise<Link> {
    const response = await this.client.put<LinkResponse>(
      `/drive/shares/${shareId}/links/${linkId}`,
      {
        Name: name,
        Hash: hash,
        SignatureAddress: signatureAddress,
      }
    );
    return response.data.Link;
  }

  /**
   * Get download URL for a file
   * @param shareId - Share ID
   * @param linkId - File link ID
   * @param revisionId - Revision ID
   * @returns Download URL and token
   */
  async getDownloadUrl(
    shareId: string,
    linkId: string,
    revisionId: string
  ): Promise<{ Blocks: Array<{ URL: string; Token: string }> }> {
    const response = await this.client.get(
      `/drive/shares/${shareId}/files/${linkId}/revisions/${revisionId}`
    );
    return response.data.Revision;
  }

  /**
   * Get file revision with block metadata for download
   * @param volumeId - Volume ID
   * @param linkId - File link ID
   * @param revisionId - Revision ID
   * @returns Revision with blocks and manifest signature
   */
  async getRevisionBlocks(
    volumeId: string,
    linkId: string,
    revisionId: string
  ): Promise<RevisionResponse> {
    const response = await this.client.get<RevisionResponse>(
      `/drive/v2/volumes/${volumeId}/files/${linkId}/revisions/${revisionId}`
    );
    return response.data;
  }

  /**
   * Download a block from storage
   * @param url - Block storage URL
   * @param token - Authorization token
   * @returns Encrypted block data
   */
  async downloadBlock(url: string, token: string): Promise<Uint8Array> {
    const response = await axios.get(url, {
      headers: {
        'pm-storage-token': token,
      },
      responseType: 'arraybuffer',
      timeout: 900000, // 15 minutes for large blocks
    });

    return new Uint8Array(response.data);
  }

  /**
   * Ping the API to keep the session alive.
   * Uses a lightweight endpoint (list volumes) to generate activity.
   */
  async keepAlive(): Promise<void> {
    try {
      await this.client.get('/drive/volumes');
      verboseLog('[Keepalive] Session ping successful');
    } catch (error) {
      // Errors here are handled by the interceptors (401 triggers refresh)
      verboseLog('[Keepalive] Session ping failed (interceptors may have refreshed token)');
    }
  }
}
