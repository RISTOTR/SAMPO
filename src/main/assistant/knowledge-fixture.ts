/**
 * Synthetic AI-Core knowledge store for authorized evaluation runs.
 *
 * Every name, identifier and value is synthetic; nothing here touches the
 * real knowledge store or the real Sampo database. The fixture mirrors the
 * world of the assistant fixture (Synthetic Mart, NORDPAY CHECKOUT) so
 * knowledge conversations can be exercised hermetically against a local
 * MCP server: merchant aliases and identities, one purchase supported by
 * two documents, a previous investigation and a missing-document record.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type SyntheticKnowledgeFixture = {
  root: string
  configPath: string
  storeRoot: string
  grantPath: string
  revokeGrant: () => void
  close: () => void
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function writeJsonl(path: string, records: Array<Record<string, unknown>>): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
}

export function createSyntheticKnowledgeFixture(directory: string): SyntheticKnowledgeFixture {
  const storeRoot = join(directory, 'store')
  const memoryRoot = join(directory, 'memory')
  const today = new Date().toISOString().slice(0, 10)
  const expires = new Date(Date.now() + 180 * 24 * 3600 * 1000).toISOString().slice(0, 10)

  // One purchase supported by two documents: a receipt and an order
  // confirmation. Both are evidence for the same purchase, never two
  // expenses.
  const receiptText =
    'Synthetic grocery receipt. Merchant Synthetic Mart. Amount 85.50 EUR. ' +
    'Order 8812. This document is synthetic evaluation content.'
  const confirmationText =
    'Synthetic order confirmation email. Merchant Synthetic Mart. Amount ' +
    '85.50 EUR. Order 8812. This document is synthetic evaluation content.'
  for (const sourceId of ['src-sampo-syn-receipt-001', 'src-sampo-syn-confirmation-002']) {
    const custody = join(storeRoot, 'sources', 'documents', sourceId)
    mkdirSync(custody, { recursive: true })
    const text = sourceId.endsWith('001') ? receiptText : confirmationText
    writeFileSync(join(custody, 'text.txt'), text)
  }
  const receiptRevision =
    'sha256:' +
    sha256File(join(storeRoot, 'sources', 'documents', 'src-sampo-syn-receipt-001', 'text.txt'))

  writeJsonl(join(storeRoot, 'sources', 'personal-finance.jsonl'), [
    {
      contract: 'evidence-source',
      version: '0.1',
      source_id: 'src-sampo-syn-receipt-001',
      title: 'Synthetic grocery receipt',
      source_type: 'receipt',
      domains: ['personal-finance'],
      custody: 'sources/documents/src-sampo-syn-receipt-001',
      locator: 'synthetic excerpt',
      period_start: '2026-12-01',
      period_end: '2026-12-31',
      recorded_at: today,
      authority: 'third-party',
      access: 'private',
      revision: receiptRevision,
      notes: 'Synthetic receipt for the December 2026 Synthetic Mart purchase.'
    },
    {
      contract: 'evidence-source',
      version: '0.1',
      source_id: 'src-sampo-syn-confirmation-002',
      title: 'Synthetic order confirmation',
      source_type: 'invoice',
      domains: ['personal-finance'],
      custody: 'sources/documents/src-sampo-syn-confirmation-002',
      locator: 'synthetic excerpt',
      period_start: '2026-12-01',
      period_end: '2026-12-31',
      recorded_at: today,
      authority: 'third-party',
      access: 'private',
      revision:
        'sha256:' +
        sha256File(
          join(storeRoot, 'sources', 'documents', 'src-sampo-syn-confirmation-002', 'text.txt')
        ),
      notes: 'Synthetic confirmation for the same December 2026 purchase.'
    }
  ])

  writeJsonl(join(storeRoot, 'entities', 'personal-finance.jsonl'), [
    {
      contract: 'domain-relationship',
      version: '0.1',
      entity_id: 'subj-sampo-syn-merchant-01',
      entity_type: 'merchant',
      label: 'Synthetic Mart',
      domains: ['personal-finance'],
      related_to: null,
      recorded_at: today,
      notes: 'Synthetic merchant subject; identity confirmed by the owner in the fixture.'
    },
    {
      contract: 'domain-relationship',
      version: '0.1',
      entity_id: 'subj-sampo-syn-intermediary-01',
      entity_type: 'payment-service',
      label: 'Nordpay',
      domains: ['personal-finance'],
      related_to: null,
      recorded_at: today,
      notes:
        'Synthetic payment intermediary. An intermediary never establishes the merchant identity behind it; the underlying merchant remains a candidate.'
    }
  ])

  writeJsonl(join(storeRoot, 'facts', 'personal-finance.jsonl'), [
    {
      contract: 'fact',
      version: '0.1',
      fact_id: 'fact-sampo-syn-merchant-001',
      kind: 'extracted-fact',
      domains: ['personal-finance'],
      subject_id: 'subj-sampo-syn-merchant-01',
      claim: 'merchant_identity',
      value: 'Synthetic Mart',
      unit: null,
      period_start: '2026-12-01',
      period_end: '2026-12-31',
      jurisdiction: null,
      source_refs: [
        {
          source_id: 'src-sampo-syn-receipt-001',
          revision: receiptRevision,
          locator: 'synthetic locator'
        }
      ],
      source_authority: 'third-party',
      extracted_at: today,
      extraction_method: 'manual-review',
      uncertainty: 'Candidate identity from one receipt; the owner has not confirmed it.',
      history: null,
      supersedes: null
    }
  ])

  writeJsonl(join(memoryRoot, 'discovery-target.jsonl'), [
    {
      contract: 'collection-memory',
      version: '0.1',
      kind: 'discovery-target',
      target_id: 'rec-tg-sampo-syn-001',
      target_kind: 'merchant',
      role: 'merchant',
      name: 'Synthetic Mart',
      aliases: ['MART', 'Synthetic Mart Oy'],
      domains: ['personal-finance'],
      basis: 'human-verified',
      review_ref: null,
      recorded_at: today,
      notes: 'Synthetic merchant with aliases.'
    },
    {
      contract: 'collection-memory',
      version: '0.1',
      kind: 'discovery-target',
      target_id: 'rec-tg-sampo-syn-002',
      target_kind: 'merchant',
      role: 'payment-intermediary',
      name: 'NORDPAY CHECKOUT',
      aliases: [],
      domains: ['personal-finance'],
      basis: 'observed',
      review_ref: null,
      recorded_at: today,
      notes: 'Synthetic payment intermediary; the underlying merchant is not established.'
    }
  ])

  writeJsonl(join(memoryRoot, 'investigation.jsonl'), [
    {
      contract: 'collection-memory',
      version: '0.1',
      kind: 'investigation',
      investigation_id: 'inv-sampo-syn-001',
      transaction_ref: 'tx-sampo-syn-001',
      transaction_source: 'synthetic-bank',
      round: 1,
      outcome: 'candidate',
      searches: [
        { term: 'NORDPAY', hits: 1 },
        { term: 'Synthetic Mart', hits: 2 }
      ],
      evidence_refs: [],
      basis: 'observed',
      recorded_at: today,
      notes:
        'Synthetic investigation of the NORDPAY CHECKOUT payment; candidate merchant Synthetic Mart, unconfirmed.'
    }
  ])

  writeJsonl(join(memoryRoot, 'missing-document.jsonl'), [
    {
      contract: 'collection-memory',
      version: '0.1',
      kind: 'missing-document',
      missing_id: 'rec-md-sampo-syn-001',
      description: 'NORDPAY CHECKOUT payment whose purpose is not visible',
      why_relevant: 'The underlying merchant evidence may exist only in email',
      domains: ['personal-finance'],
      last_checked: today,
      refs: ['tx-sampo-syn-001'],
      basis: 'observed',
      recorded_at: today,
      notes: null
    }
  ])

  const grantPath = join(storeRoot, 'permissions', 'grants.jsonl')
  const grant = {
    contract: 'retrieval-permission',
    version: '0.1',
    grant_id: 'grant-sampo-syn-001',
    caller: 'sampo',
    scope: ['personal-finance'],
    record_types: [
      'fact',
      'evidence-source',
      'domain-relationship',
      'verification',
      'contradiction',
      'correction',
      'collection-memory'
    ],
    operations: ['search'],
    granted_by: 'owner — synthetic evaluation',
    granted_at: today,
    expires_at: expires,
    revoked_at: null,
    notes: 'Synthetic evaluation grant.'
  }
  writeJsonl(grantPath, [grant])

  const configPath = join(directory, 'knowledge-config.json')
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        caller: 'sampo',
        store_root: storeRoot,
        memory_root: memoryRoot,
        index_path: join(directory, 'index.db'),
        sampo_operations: ['search'],
        sampo_domains: ['personal-finance']
      },
      null,
      2
    )
  )

  return {
    root: directory,
    configPath,
    storeRoot,
    grantPath,
    revokeGrant: () => {
      const revoked = { ...grant, revoked_at: today }
      writeJsonl(grantPath, [revoked])
    },
    close: () => {
      rmSync(directory, { recursive: true, force: true })
    }
  }
}
