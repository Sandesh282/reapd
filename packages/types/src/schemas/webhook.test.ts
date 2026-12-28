// packages/types/src/schemas/webhook.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  IssueCommentWebhookPayloadSchema,
  parseForkPreviewApprovalCommand,
} from './webhook.js';

const VALID_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

void test('parseForkPreviewApprovalCommand accepts only exact /reapd preview <40-char sha> comments', () => {
  assert.equal(
    parseForkPreviewApprovalCommand(`/reapd preview ${VALID_SHA}`),
    VALID_SHA,
  );
  assert.equal(
    parseForkPreviewApprovalCommand(`  /reapd   preview   ${VALID_SHA.toUpperCase()}  \n`),
    VALID_SHA,
  );

  // Reject bare command, abbreviated SHAs, non-hex, quoted replies, extra text, and multiline comments
  for (const rejected of [
    '/reapd preview',
    `/reapd preview ${VALID_SHA.slice(0, 7)}`,
    `/reapd preview ${VALID_SHA.slice(0, 39)}`,
    `/reapd preview ${VALID_SHA}a`,
    `/reapd preview ${'g'.repeat(40)}`,
    `> /reapd preview ${VALID_SHA}`,
    `LGTM!\n/reapd preview ${VALID_SHA}`,
    `/reapd\npreview ${VALID_SHA}`,
    `/reapd preview\n${VALID_SHA}`,
    `/reapd\r\npreview ${VALID_SHA}`,
    `/reapd preview\r\n${VALID_SHA}`,
    `/reapd preview ${VALID_SHA} --force`,
    '```/reapd preview ' + VALID_SHA + '```',
    '',
  ]) {
    assert.equal(
      parseForkPreviewApprovalCommand(rejected),
      null,
      `Expected ${JSON.stringify(rejected)} to be rejected`,
    );
  }
});

void test('IssueCommentWebhookPayloadSchema validates PR issue_comment payloads', () => {
  const parsed = IssueCommentWebhookPayloadSchema.parse({
    action: 'created',
    issue: {
      number: 42,
      title: 'Fix bug from fork',
      state: 'open',
      pull_request: { url: 'https://api.github.com/repos/org/repo/pulls/42' },
    },
    comment: {
      id: 9001,
      body: `/reapd preview ${VALID_SHA}`,
      user: { login: 'maintainer', id: 7, type: 'User' },
    },
    repository: {
      id: 100,
      name: 'repo',
      full_name: 'org/repo',
      owner: { login: 'org', id: 1 },
      private: false,
    },
    installation: { id: 555 },
    sender: { login: 'maintainer', id: 7, type: 'User' },
  });

  assert.equal(parsed.issue.number, 42);
  assert.equal(parsed.comment.user.type, 'User');
  assert.ok(parsed.issue.pull_request);
});
