import React from 'react';
import type { ReviewSourceLink } from '../types';
import { reviewSourceSummary } from '../reviewLink';

export interface ReviewLinkBarProps {
  source: ReviewSourceLink;
  sourceTitle: string;
  sourceAvailable: boolean;
  onOpenSource: () => void;
}

/**
 * #151: compact provenance strip for a linked second-opinion tab. It names the
 * source session and the exact captured snapshot; "Open source" jumps back.
 */
export function ReviewLinkBar({ source, sourceTitle, sourceAvailable, onOpenSource }: ReviewLinkBarProps) {
  const capturedLabel = Number.isFinite(source.capturedAt)
    ? new Date(source.capturedAt).toISOString()
    : 'unknown capture time';
  return (
    <div className="review-link-bar" role="group" aria-label="Review source">
      <span className="review-link-text">
        <span className="review-link-title" title={sourceTitle}>
          Review of {sourceTitle}
        </span>
        <span className="review-link-meta" title={`Captured ${capturedLabel}`}>
          {reviewSourceSummary(source)}
        </span>
      </span>
      <button
        type="button"
        className="btn-subtle review-link-open"
        disabled={!sourceAvailable}
        title={sourceAvailable ? 'Open the source session' : 'Source session is no longer available'}
        onClick={onOpenSource}
      >
        Open source
      </button>
    </div>
  );
}
