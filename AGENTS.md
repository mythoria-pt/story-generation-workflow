# AGENTS.md — Copilot/Vibe Playbook

Email event identity, generation recovery and the coordinated delivery-ledger rollout are documented in [the shared email reliability runbook](../docs/EMAIL_DELIVERY_RELIABILITY.md). Keep the successful generation run ID stable across immediate and recovered notifications; copied stories are not generation events. Deploy the authenticated candidate API before enabling Notification Engine recovery.

## 1. Quick Context

- **Runtime**: Node.js 24.18.1 LTS (ESM) + Express, compiled with TypeScript 7 and path aliases (`@/...`).
- **Purpose**: Run Google Cloud Workflows, talk to Google GenAI/OpenAI, persist progress in PostgreSQL, and publish text, art, audio, and print assets for the Mythoria platform.
- **Entrypoint**: `src/index.ts` registers middleware (notably `apiKeyAuth`), routes under `/ai`, `/audio`, `/api/*`, `/internal/*`, `/debug`, and performs graceful shutdowns.
- **Auth**: Every external route requires `x-api-key` matching `STORY_GENERATION_WORKFLOW_API_KEY`. There is no JWT or session fallback.
- **State stores**: `drizzle/` (story DB) and `drizzle-workflows/` (workflow metadata). Keep the sibling `mythoria-webapp` repo nearby for shared migrations and schema sync scripts.

## 2. Share-This-First Checklist

When you spin up another agent (or Copilot Workspace) paste the following facts so it stays unblocked:

1. **Environment files**: `.env.local` overrides `.env`, `.env.test` is wired through `src/tests/setup.ts`.
2. **Critical variables**: `DB_*`, `WORKFLOWS_DB_*`, `STORY_GENERATION_WORKFLOW_API_KEY`, `TEXT_PROVIDER`, `IMAGE_PROVIDER`, `GOOGLE_GENAI_*`, `OPENAI_*`, `STORAGE_BUCKET_NAME`, `GHOSTSCRIPT_BINARY`, `TEMP_DIR`, `NOTIFICATION_ENGINE_*`, `MYTHORIA_ADMIN_URL`, `MYTHORIA_ADMIN_API_KEY`, `TTS_*` (incl. `TTS_PROVIDER`, `TTS_MODEL`, `TTS_VOICE`, `TTS_EXPRESSIVE_DIRECTION_ENABLED`), `FFPROBE_BINARY`.
3. **Commands must run via PowerShell**: every script assumes `pwsh` semantics (`&&` is invalid, use `;`).
4. **Database access**: migrations live next door (`../mythoria-webapp/drizzle`). Use the `schema:sync*.ps1` scripts before editing `src/db/schema/*`.
5. **Workflows**: YAML lives in `workflows/*.yaml`; deploy through `npm run deploy` or `npm run deploy:fast` (workflow only). Keep Cloud Run + Workflows in sync.
6. **Secrets**: real deployments fetch secrets from Google Secret Manager; local dev reads `.env`. Never log secret values, only flags (`hasKey: true`).

## 3. Prompting Patterns for Agents

- **Positive instructions**
  - Ask clarifying questions when requirements conflict or data is missing (e.g., “Should audit logs include token usage?”).
  - Mirror the repo’s conventions: two-space indentation, single quotes, named exports, no console logging outside tests.
  - Prefer modifying existing modules over adding new packages; challenge requests to add dependencies unless clearly justified.
- **Negative instructions**
  - Do not assume JWT auth, OAuth, or GraphQL exist here—they do not. Everything is API-key + REST.
  - Avoid editing generated SQL in `drizzle/` manually; use migrations or sync scripts.
  - Do not remove retry / safety guardrails unless explicitly asked; they are compliance requirements.
  - Never emit secrets or production URLs beyond what is already in the repo.

## 4. Runbooks (pick-and-go recipes)

### Local environment

```powershell
pwsh -NoProfile -Command "npm install"
pwsh -NoProfile -Command "cp .env.example .env"
pwsh -NoProfile -Command "npm run env:validate"
pwsh -NoProfile -Command "npm run dev"
```

- Want type safety? `npm run typecheck`. Build and type checking use the TypeScript 7 CLI via `typescript-native`. Keep the `typescript` package on TypeScript 6 while Jest and ESLint require its JavaScript compiler API.
- Jest unit tests? `npm test` (see `src/tests/setup.ts`). Match the Jest preset to the CommonJS output of `tsconfig.test.json` so the coverage collector uses the same module mode. The npm overrides for Jest and `test-exclude` pin patched `glob` and `minimatch` versions. Remove them once the upstream dependency ranges resolve to patched releases.
- Lint/format? `npm run lint`, `npm run format`.

### Database + schema

- Story DB migrations come from the webapp repo; inside SGW use `npm run schema:sync` to pull latest generated schema files.
- To inspect DBs quickly without writes: `npm run db:studio` (opens Drizzle Kit UI).
- Workflow DB helpers mirror story DB commands: `npm run workflows-db:migrate`, `npm run workflows-db:push`.

### Workflows + deploys

- Full deploy (container + workflow): `npm run deploy`.
- Workflow-only update (YAML change, no new container): `npm run deploy:fast`.
- Logs (Cloud Run): `npm run logs` (batch) or `npm run logs:tail` (stream).
- Workflow execution helper: `npm run execute-workflow -- --storyId=<id> --runId=<id>`.

### AI + retry troubleshooting

- Image safety recovery uses `src/prompts/en-US/image-prompt-safety-rewrite.json` and returns 422 when it cannot produce an image. The story workflow skips optional images after their retry budget is exhausted.
- Retry helpers live in `src/shared/retry-utils.ts`. The story workflow issues at most two requests per image and waits 60 seconds before retrying an eligible failure. A chapter image request returning 400, 404, or 409 stops the run.
- To inspect prompt rewrites, query `token_usage_tracking` for `action = 'prompt_rewrite'` or find image request and attempt logs by `imageRequestId`.

### Print + CMYK

- Ghostscript + ICC profiles are required before running `src/services/cmyk-conversion.ts`.
- The Docker build bundles the tracked profiles in `icc-profiles/`. For local checks, follow [the print validation guide](docs/print.md#testing--validation).
- Print API entry: `/internal/print/generate` (see `src/routes/print.ts`). RGB + CMYK PDFs upload to the story folder in the storage bucket.
- Print QA runs after PDF generation. Critical findings and technical QA failures alert operators while preserving the generated PDFs. The workflow records PDF completion and QA status before customer delivery, then records the delivery outcome separately.
- QA artifacts live under `{storyId}/print/qa/` in GCS. The canonical implementation notes are in `docs/print.md`; `docs/printing.md` is a compatibility pointer for teams still using the older filename.

## 5. Quick Reference Tables

| Area             | File(s)                                                                                                     | Notes                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Auth             | `src/middleware/apiKeyAuth.ts`                                                                              | Rejects every request without `x-api-key`; no bypass even in dev.            |
| Workflows        | `workflows/story-generation.yaml`, `workflows/audiobook-generation.yaml`, `workflows/print-generation.yaml` | YAML is the source of truth for orchestration; keep comments minimal.        |
| AI Providers     | `src/ai/providers/google-genai/*`, `src/ai/providers/openai/*`                                              | Text + image share token tracking via `src/ai/token-tracking-middleware.ts`. |
| Prompt Templates | `src/prompts/images/*.json`, `src/prompts/en-US/*.json`                                                     | Conditional handlebars syntax; see `PromptService` for rendering rules.      |
| Storage          | `src/services/storage-singleton.ts`, `src/services/storage.ts`                                              | Wraps Google Cloud Storage client; prefer singleton to avoid socket churn.   |
| Print QA         | `src/services/print-quality.ts`, `src/services/print-quality-rules.ts`, `src/routes/print.ts`               | Deterministic QA, bounded interior auto-fix, admin alerts, and QA reporting. |

## 6. Expectations for Contributions

- Challenge unclear tickets: if requirements contradict docs, flag them instead of guessing.
- When touching business logic, add or update Jest coverage in `src/tests/` and mention the relevant scripts in PR descriptions.
- Keep documentation synchronized (see `docs/README.md` for the index). If you create a new convention, add or update the closest `AGENTS.md` to keep future agents aligned.

Need more context? Read `docs/overview.md` for the narrative, `docs/ai.md` for retry/safety specifics, and `docs/deployment.md` before touching Cloud Run config.

## Story templates guidance

See [docs/story-templates.md](docs/story-templates.md). Guidance is available to all authenticated authors. Preserve private AI content handling, atomic workflow-DB quotas, deterministic story preferences and accepted-job recovery. Routine tests must not run migrations or integration fixtures against the shared production database.

## Referral platform v1 (2026-09-09)

See the [referral implementation and operations guide](docs/referrals.md) for this service's responsibilities, updated contracts, configuration, schema ownership and validation. The feature is implemented locally; production migration, deployment and pilot activation require their separate rollout checkpoints.

## Audiobook TTS (gemini-3.8-flash-tts)

See [docs/audio-narration-system.md](docs/audio-narration-system.md) for the full pipeline. Key rules:

- Default provider is `google-genai` with `gemini-3.8-flash-tts` as the only accepted Gemini TTS model. OpenAI (`gpt-4o-mini-tts`) is the alternative. Rollback to an older model means redeploying the previous Cloud Run revision.
- Expressive narration (`TTS_EXPRESSIVE_DIRECTION_ENABLED`) defaults to off in code, but the production Cloud Run environment enables it with `TTS_DIRECTION_MODEL=gemini-4-hydrogen`. When off, chunks are sent with the plain per-locale base style.
- Voice resolution lives in `src/services/voice-registry.ts`. It must stay in sync with `mythoria-webapp/src/lib/voice-options.ts` and `mythoria_admin/src/lib/voice-options.ts` across the three repos.

## Story-created notification recovery

`GET /internal/notifications/story-created-candidates` requires `x-api-key` and lists completed story generation runs from workflows_db. Optional ISO `from` and `to` define an inclusive window (default: seven days ending now); `limit` is 1–100. Follow `nextCursor` until null, including empty pages. The opaque cursor preserves the window and completion-time/run-ID position. `GET /internal/notifications/story-created-candidates/:runId` returns one eligible candidate or 404. Each candidate has `runId`, `storyId`, and ISO `completedAt`; neither endpoint asserts the core story is published or email is safe to resend. Explicit storyGeneration runs and legacy null-metadata runs with completed generation steps qualify. Notification Engine must check delivery state and core story eligibility before recovery.

## AI Biographer Phase 1

See [docs/biographer.md](docs/biographer.md). Owner projects and archival durability are WebApp-owned; the dedicated live gateway uses single-use participant admission and server-side Vertex credentials. See [model selection, prompt audit and AI usage](docs/ai-upgrade.md) for BIOGRAPHER_LIVE_MODEL, the authenticated usage relay and offline comparison. Preserve approved source snapshots, persona and outline. Flags default off; no production migration, paid provider call or deployment is implied by local implementation.

See [Story Whisperer voice and structure contracts](docs/biographer.md) for authenticated voice admission and private image handling in ordinary wizard stories.

## Paid physical-order proofs

Paid physical-order proof generation uses the API-key-protected `POST /internal/print/order-proof` contract and private `PRINT_PROOF_BUCKET` described in [print.md](docs/print.md#paid-physical-order-proofs). Keep A5 and Square Lulu interiors pinned to their actual source page counts. Render the cover using the accepted `coverPageCount` and the matching Lulu dimensions.

For `recheckOnly: true`, compare the frozen manuscript against the pinned standard proof without rendering, changing stored artifacts or clearing unrelated QA findings.

Run the bounded chapter spacing search before pinning a standard paid interior. For automatic corrections, use `previousRunId` to retain the selected manuscript and artwork. Preserve the layout warning and print defect findings for WebApp, and keep the standard proof's final PDFs private and immutable.

The A5 Lulu paperback front illustration extends through the bleed. Review embedded lettering against the trim and safe-area guides when validating the final cover.

Self-print PDF recovery signs only the archive tied to the funded request. See [customer PDF recovery](docs/print.md#customer-pdf-recovery) for archive and notification compatibility.

## Premium illustrated books

See [premium-books.md](docs/premium-books.md) for the saved book marker, private storage, image configuration, same-run operator recovery and spread correction contract. Keep each spread’s canonical text and artwork derivatives under the same immutable published revision.

The frozen `editionLayout` selects the generation and print renderer. Embedded-lettering editions require verified native-resolution artwork and a separately typeset publication page. A retry must preserve the frozen layout, manuscript and any accepted page artwork.

The optional frozen `generationDesignVersion` selects cover treatment and stage order. Version 1 starts with the lettered front cover after planning and verifies the exact trimmed title. The back art is wordless and reserves the lower-left badge area. Keep episodic objects and locations local to each scene. `PREMIUM_TEXT_MODEL` configures new premium runs independently of standard story text.

`artDirectionVersion: 1` freezes one visible-cast, actor, action, target, prop and framing assignment per illustration. Keep props with the action and scene where they belong. Exact visual transcription and measured trim clearance are required for new lettering. Prior versions continue to use their existing review contract.

## Live voice routing

Deploy the same SGW image to the API and separate interview gateway. Both need the paid Gemini API key for global Gemini 4 Live and Vertex EU prediction access for Gemini 3.8 Live setup fallback. See [the voice runbook](docs/biographer.md). Never log provider error payloads, audio or credentials.

## Direct payments integration

WebApp owns payment and entitlement decisions. SGW accepts an optional `directJobId` for text edits, image edits and translations, reports terminal outcomes to the WebApp, and supports reconciliation through authenticated polling. Edit deduplication is process-local. When a job is missing after an uncertain worker response, use the WebApp hold and inspect the saved story before scheduling a replacement. Protected self-print dispatch verifies the WebApp funding request and preserves the reserved payload for recovery. Delayed callbacks preserve a run’s first terminal status and timestamp. Use the existing explicit resume command for authorized same-run recovery. Historical analytics fields and attribution credits stay available. Generated marketing copy uses the supplied current payment terms. See the [shared direct-payments guide](../docs/DIRECT_PAYMENTS.md).
