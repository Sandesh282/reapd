// packages/types/src/schemas/webhook.ts
// Zod schemas for GitHub pull_request webhook payloads.
// These are the single source of truth — TypeScript types are derived from them.

import { z } from 'zod';

export const GitHubUserSchema = z.object({
  login: z.string().max(128),
  id: z.number().int().positive(),
  type: z.string().max(32).optional(),
});

export const GitHubRefSchema = z.object({
  sha: z
    .string()
    .regex(/^[0-9a-f]{40}$/i, 'Expected 40-char hex commit SHA')
    .transform((s) => s.toLowerCase()),
  ref: z.string().max(255),
  label: z.string().max(512).optional(),
  repo: z
    .object({
      id: z.number().int().positive(),
      full_name: z.string().max(260).optional(),
    })
    .nullable()
    .optional(),
});

export const GitHubRepositorySchema = z.object({
  id: z.number().int().positive(),
  name: z.string().max(128),
  full_name: z.string().max(260),
  owner: GitHubUserSchema,
  private: z.boolean(),
  default_branch: z.string().max(255).default('main'),
});

export const GitHubPullRequestSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().max(512),
  state: z.enum(['open', 'closed']),
  user: GitHubUserSchema,
  head: GitHubRefSchema,
  base: GitHubRefSchema,
  merged: z.boolean().nullable().default(false),
  draft: z.boolean().default(false),
});

export const PullRequestWebhookPayloadSchema = z.object({
  action: z.enum(['opened', 'synchronize', 'reopened', 'closed']),
  number: z.number().int().positive(),
  pull_request: GitHubPullRequestSchema,
  repository: GitHubRepositorySchema,
  installation: z.object({ id: z.number().int().positive() }).optional(),
  sender: GitHubUserSchema,
});

export const IssueCommentWebhookPayloadSchema = z.object({
  action: z.enum(['created', 'edited', 'deleted']),
  issue: z.object({
    number: z.number().int().positive(),
    title: z.string().max(512),
    state: z.enum(['open', 'closed']),
    pull_request: z.object({ url: z.string().optional() }).passthrough().optional(),
  }),
  comment: z.object({
    id: z.number().int().positive(),
    body: z.string().max(65_536),
    user: GitHubUserSchema,
  }),
  repository: GitHubRepositorySchema,
  installation: z.object({ id: z.number().int().positive() }).optional(),
  sender: GitHubUserSchema,
});

const FORK_PREVIEW_COMMAND_REGEX = /^\/reapd[ \t]+preview[ \t]+([0-9a-f]{40})$/i;

/**
 * Parses a strict fork preview approval comment: `/reapd preview <40-char hex sha>`.
 * Requires the entire trimmed comment body to match so quoted replies (`> /reapd preview ...`),
 * bare `/reapd preview`, abbreviated SHAs, or embedded commands never trigger a build.
 */
export function parseForkPreviewApprovalCommand(body: string): string | null {
  const match = FORK_PREVIEW_COMMAND_REGEX.exec(body.trim());
  return match?.[1] ? match[1].toLowerCase() : null;
}

// Derived TypeScript types — never define these manually
export type PullRequestWebhookPayload = z.infer<typeof PullRequestWebhookPayloadSchema>;
export type IssueCommentWebhookPayload = z.infer<typeof IssueCommentWebhookPayloadSchema>;
export type GitHubPullRequest = z.infer<typeof GitHubPullRequestSchema>;
export type GitHubRepository = z.infer<typeof GitHubRepositorySchema>;

/**
 * Normalised, verified webhook event — the output of HMAC verification +
 * Zod parsing. This is what the service layer receives.
 */
export interface VerifiedPrWebhook {
  deliveryId: string;
  eventType: 'pull_request' | 'issue_comment';
  action: 'opened' | 'synchronize' | 'reopened' | 'closed' | 'approved';
  prNumber: number;
  prTitle: string;
  commitSha: string;
  branchName: string;
  authorLogin: string;
  repoId: string;          // UUID of the repositories row
  installationId: number;
  ttlSeconds: number;
  /** True when the deployment originates from an approved external fork PR. */
  isFork?: boolean;
}

