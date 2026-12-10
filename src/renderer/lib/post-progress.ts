import type { PostProgress } from '../../shared/zernio-posts'

export type PostSendingStage = 'preparing' | 'uploading' | 'publishing'

/**
 * What the Post dialog shows while main works: its checks, then the upload (only when this try
 * uploads; a retry can reuse an earlier upload), then the create request, which can't be
 * cancelled. Cancel is offered until the create request starts (BUG-065).
 */
export function postSendingStage(progress: PostProgress | null): PostSendingStage {
  return progress?.phase ?? 'preparing'
}
