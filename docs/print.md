# Print & CMYK Pipeline

SGW produces two PDF sets per story—RGB (screen) and CMYK (print-ready)—and stores them alongside other assets in Google Cloud Storage. This document merges the former implementation notes, CMYK conversion guide, and troubleshooting checklist.

## Premium Admin PDF export

Admin uses `GET` and `POST /internal/print/premium-admin/{storyId}/{revision}` for status and generation, and `GET /internal/print/premium-admin/{storyId}/{revision}/{runId}/{part}` to sign a file. The service checks the SGW API key and the existing Admin API key. It verifies that the story has the requested published revision and reuses a matching completed customer self-print package when one is available. Staff exports create no customer credit record, fulfillment request or email. Completion and retry state stays in the workflows database. A retry reserves the same export run and starts a new attempt only when the previous attempt failed or its lease expired.

The `print-generation` workflow dispatches the staff attempt to its own API-key-protected worker. The renderer stages the pinned edition and content-addressed PDFs in `PREMIUM_BOOK_BUCKET` under `{storyId}/premium/revisions/{revision}/admin-print/{rendererVersion}/{attemptId}/`. Download validation checks the package checkpoint and all referenced object generations. An individual Admin download uses a five-minute V4 link scoped to the selected generation. Deploy SGW and its `print-generation` workflow before enabling the corresponding Admin controls.

## Components & flow

1. **Print service** (`src/services/print.ts`) renders HTML templates into `interior.pdf` and `cover.pdf` via Puppeteer using trim-size + paper-caliper data from `src/config/paper-caliper.json`. It now inserts soft hyphen opportunities into large-font chapter HTML (`children_0-2`, `children_3-6`, `children_7-10`) before rendering so justified child-reader layouts can break long words cleanly. It post-processes the interior PDF to enforce page ordering rules (see below) before any color work happens.
2. **CMYK conversion service** (`src/services/cmyk-conversion.ts`) calls Ghostscript to convert each RGB PDF to CMYK (`*-cmyk.pdf`). Interior generation now creates a grayscale-only copy for text pages and merges it with full-CMYK image pages so non-art pages stay K-only.
3. **Print QA service** (`src/services/print-quality.ts`) runs immediately after generation. It downloads the freshly generated PDFs/HTML from GCS, applies deterministic layout checks, tries bounded interior-only reflow fixes for sparse chapter endings, renders preview images for multimodal review, and uploads `report.json` plus preview artifacts under `{storyId}/print/qa/`.
4. **Workflow** (`workflows/print-generation.yaml`) now calls `POST /internal/print/quality-check` after `POST /internal/print/generate`. If critical issues remain, it then calls `POST /internal/print/quality-alert` before any customer-facing self-print notification.
5. **Storage layout**: `{storyId}/print/interior.pdf`, `{storyId}/print/cover.pdf`, matching `*_cmyk.pdf` outputs, HTML debug files, and QA artifacts under `{storyId}/print/qa/`.

### Chapter hyphenation

- Automatic hyphenation is applied only to the large-font target audiences: `children_0-2`, `children_3-6`, and `children_7-10`.
- SGW inserts discretionary soft hyphen characters into chapter HTML before Puppeteer renders the PDF. The visible `-` appears only if the browser actually breaks the line at that point.
- The current implementation lives in `src/utils/print-hyphenation.ts` and is called from `src/services/print.ts` during chapter HTML generation.
- The HTML template sets the document `lang` and enables manual hyphenation for those chapter blocks so Chromium honors the inserted soft hyphens consistently in PDF output.
- Manual overrides are supported: if editorial content already contains `&shy;`, the renderer will respect it. Language-specific exception words can also be added in `LANGUAGE_EXCEPTIONS` inside `src/utils/print-hyphenation.ts`.

### Skipping QA (`skipQA` flag)

Both `/internal/print/generate` and `/print/self-service` accept an optional `skipQA: boolean` field (default `false`).

When `skipQA` is `true`, `print-generation.yaml` skips the `qualityCheckPDF` and `notifyPrintQaAdmins` steps entirely — the workflow goes straight from PDF generation to customer notification. This is intended for bulk, low-stakes campaigns (e.g. World Book Day) where throughput matters more than QA. The flag is echoed through `SelfPrintWorkflowPayload` and stored in run metadata.

### Self-print workflow hooks

- `POST /print/self-service` receives requests from the web app, dedupes recipients (author auto-added when possible), reserves the supplied workflow ID, and launches `print-generation` only once.
- The workflow payload contains `delivery` metadata (locale, requestedBy, etc.) so `print-generation.yaml` can call `/internal/print/self-service/notify` only after QA finishes. Customer emails use the generated assets or the set promoted by QA, including any accepted interior reflow fix.
- Generated PDFs remain deliverable after critical QA findings, an internal QA failure, a QA timeout, or an instance termination. QA reports `review_failed` when it cannot complete. The workflow uses the generated PDFs if QA returns no result, and calls the operational alert endpoint with a synthetic finding.
- `RunsService` persists `gcpWorkflowExecution` (Cloud Workflows execution id) allowing Notification Engine to echo the identifier back inside `metadata.workflowExecutionId` for observability dashboards.

### QA checks and auto-fix scope

- Deterministic checks currently cover chapter starts on odd pages, unexpected blank interior pages, sparse chapter-ending pages, cover spine policy (<60 interior pages means no spine text), HTML double spaces, inline chapter font-size overrides, and minimum 5 mm text-safe margins. The font-size check accepts inherited sizes and short `em` or `strong` emphasis up to 120% of the surrounding type. Other size changes remain editorial findings for paid proofs.
- Auto-fix v2 remains limited to sparse chapter endings, but it now escalates per chapter instead of applying one blanket profile to every sparse chapter. The QA service runs a greedy-restart search over bounded body-text-only soft/medium/strong/strong-plus/maximum override candidates: it renders one interior-only candidate at a time, accepts the first safe sparse-count reduction, records the accepted baseline signature to avoid repeated states, and then restarts from the new baseline. It never accepts candidates that introduce new critical issues, fail to reduce sparse-chapter count, or drop below the 5 mm margin floor.
- Intermediate QA attempts render only the RGB interior PDF needed for deterministic checks. Cover PDFs are reused unchanged, and CMYK work is deferred until the final accepted interior so the search does not waste time regenerating cover or CMYK assets for rejected candidates.
- If the bounded search removes every sparse-ending critical, QA returns `passed_with_fixes`. If the search safely improves some chapters but leaves others unresolved, QA still promotes the best safe partial baseline, returns `critical_issues_remaining`, keeps `fixesApplied` populated, and includes the promoted PDF URLs in `printResult`. When the original run requested CMYK output, SGW regenerates the interior CMYK file once for the final accepted interior only.
- Visual review is layered on top of the deterministic checks. QA uploads cover and chapter-opening preview PNGs, then asks Google GenAI for a JSON-only pre-press review focused on title visibility, logo/QR placement, bleed/composition, and obvious interior visual issues.
- The workflow records the PDFs and QA outcome on the completed run before customer email. Run metadata includes `printQaStatus`, `printQaReportUrl`, counts, applied fixes, `printQaAlertSent`, and `printQaAlertFailureReason`.

### Delivery and alert outcomes

- `printDeliveryStatus` starts as `pending` for customer delivery and `not_requested` for direct generation. The workflow persists `sent` after an explicit Notification Engine sent result, `accepted` while the engine reports pending or sending, `failed` after an explicit failure, and `unknown` when confirmation is unavailable. Provider completion is separate from PDF completion.
- The QA alert sends the run ID as the legacy entity ID and uses the stable `Idempotency-Key: print-qa-critical:<runId>`. The deployed legacy Notification Engine reports per-recipient outcomes and can return HTTP 200 for a partial send. The workflow retries only a confirmed manager lookup failure, which happens before dispatch. It records partial, accepted and unknown delivery separately from confirmed sends, and a lost response does not trigger a resend. This path also accepts explicit delivery status from a ledger-enabled engine.
- Manager lookup and notification dispatch failures return structured reasons. After the final unsuccessful alert attempt, the workflow logs an ERROR with event `print_qa_alert_delivery_failed`, story and run IDs, QA status and reason. This also covers a successful manager lookup with an empty recipient list.

### Memory profiling

During generation, the worker renders the interior and cover serially, converts them in sequence and uploads one PDF buffer at a time. It removes the per-run working directory on exit. QA keeps only the active candidate files and cleans its own working directory on exit.

Filter SGW logs for `event=print_memory_sample` and the run ID to compare generation, PDF upload, QA downloads, deterministic checks, reflow, visual review and completion. Node fields are bytes. Linux cgroup v2 fields expose current usage, instance peak, limit and memory events when available. Peak values cover the lifetime of the process or cgroup, so compare neighboring samples and correlate with Cloud Run memory termination logs. Application code cannot log a final snapshot after the instance is killed.

A local Node 24.18.1 macOS probe used a 24-page synthetic PDF with twelve 1,536×2,048 JPEG images alternating with text pages. The image extraction and resource scan found the same twelve pages. Stage results are independent runs.

| Stage                                             |                           Measured peak |
| ------------------------------------------------- | --------------------------------------: |
| PDF.js text extraction                            |                        193 MiB Node RSS |
| PDF.js image discovery with image output disabled |                        630 MiB Node RSS |
| XObject resource inspection                       |                        157 MiB Node RSS |
| Six 1,200-pixel visual previews                   |                        434 MiB Node RSS |
| Ghostscript full-CMYK conversion                  | 197 MiB summed Node and Ghostscript RSS |
| Chromium interior and cover rendering in parallel |  1,635 MiB summed Node and Chromium RSS |
| Chromium interior and cover rendering serially    |  1,111 MiB summed Node and Chromium RSS |

The Chromium comparison used four synthetic 1,536×2,048 illustrations and a separate single-image cover. Process-tree sampling ran every 50 ms. Summed RSS can count shared pages more than once. macOS has no Linux cgroup accounting, so these measurements do not establish a Cloud Run memory limit or reproduce an instance-level OOM.

## Configuration checklist

| Item           | Notes                                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Ghostscript    | Install locally or bake into Docker; point `GHOSTSCRIPT_BINARY` to `gs` (Linux) or `gswin64c.exe` (Windows).                      |
| Temp directory | `TEMP_DIR` defaults to system temp. Override (e.g., `/tmp/mythoria-print`) if the container needs a dedicated mount.              |
| ICC profiles   | The Docker build copies the checked-in `icc-profiles/` directory. `src/config/icc-profiles.json` maps profile names to filenames. |
| Paper config   | `paper-caliper.json` defines trim size (170×240mm), bleed, safe zones, and caliper used for spine width math.                     |
| Pub/Sub        | Print jobs can be triggered by webapp orders via topic `mythoria-print-requests`, which in turn calls the workflow.               |

## Page layout processing (interior)

- **Image detection:** Generation and deterministic QA inspect image XObject resources in the PDFs generated by Chromium, including images inside forms. This finds illustrated pages without decoding or rasterizing their pixels. Page reordering ignores front matter.
- **Recto rule:** Chapters must open on an odd page. When the chapter image would land on an odd page, the processor flips the sequence so text comes first and the image moves after the chapter text. If the image is already on an even page, the existing image→text order is kept. Debug logs track both the original and final positions of image pages.
- **Outputs:** `processPages` returns the reordered page map and the final image-page numbers (after reordering) so downstream CMYK conversion can keep art in color while grayscaling text pages. The `imagePagesDetected` array contains page numbers in their **final positions after reordering**, not their original positions.

## CMYK conversion specifics

- The cover and color interior pages select `PSOCoatedNPscreen` by default. The converter passes the corresponding `PSO_Coated_NPscreen_ISO12647_eci.icc` to Ghostscript as `-sDefaultCMYKProfile`.
- If the selected file is missing or detected as a placeholder, conversion uses Ghostscript’s built-in CMYK handling and logs `Using built-in CMYK conversion (no ICC profile)`.
- The current Ghostscript invocation writes PDF 1.4 and does not configure PDF/X mode or a catalog output intent. Verify a printer’s PDF/X and output-intent requirements before using these files.
- If CMYK conversion throws during print-set generation, the service logs `CMYK conversion failed, continuing with RGB only` and retains the RGB PDFs.

### Interior grayscale + color merge

- The CMYK service now renders two intermediate interiors:
  - **Grayscale/K-only:** Ghostscript conversion with `/DeviceGray` and black-preservation flags for all non-image pages.
  - **Color CMYK:** Standard CMYK conversion.
- Using the image-page list from the processor, the service recombines pages so:
  - **Chapter image pages** stay full CMYK color.
  - **All other pages** are replaced with the grayscale/K-only pages, preserving deep black text and keeping non-image spreads strictly B/W.
- Covers remain full CMYK; selective grayscale applies only to the interior.

## Testing & validation

| Intent                                    | Command                                                      |
| ----------------------------------------- | ------------------------------------------------------------ |
| Verify Ghostscript presence               | `gs --version` or `gswin64c.exe --version` on Windows        |
| Run print-quality and page layout tests   | `npm test -- --runInBand print-quality pdf-page-processor`   |
| Check the selected ICC profile is bundled | Compare `icc-profiles/` with `src/config/icc-profiles.json`. |

Run print API smoke tests with synthetic PDFs and isolated database and storage configuration. The print generation route writes job state and uploads assets.

### Deployment tips

- Allocate **2 vCPU / 2–4 GiB RAM** on Cloud Run; CMYK conversion peaks around ~500 MB per PDF.
- Set request timeout ≥900 s; large interiors need time for Puppeteer + Ghostscript.
- The Docker build installs Ghostscript and copies the checked-in ICC profiles into the image.

## Troubleshooting

| Symptom                                      | Likely cause                                                        | Fix                                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `Command failed: gswin64c.exe ...`           | Ghostscript missing, wrong path, or placeholder ICC treated as real | Install Ghostscript, update `GHOSTSCRIPT_BINARY`, and confirm the configured ICC profile is present and larger than 100 KB. |
| `Using built-in CMYK conversion` log in prod | ICC not bundled into image                                          | Ensure Docker build copies `icc-profiles/` and `src/config/icc-profiles.json` points to valid filenames.                    |
| Temp-file permission errors                  | `TEMP_DIR` unwritable inside container                              | Set `TEMP_DIR=/tmp/mythoria-print` and ensure the Cloud Run service account can write there.                                |
| Cover alignment issues                       | Paper caliper or trim settings mismatched to provider spec          | Adjust `src/config/paper-caliper.json` and redeploy; confirm bleed = 3 mm and safe zone 10 mm per current assumptions.      |

## Reference outputs

Each successful run uploads these objects under `{storyId}/print/`:

- `interior.pdf` / `cover.pdf` – RGB reference versions for web preview.
- `interior_cmyk.pdf` / `cover_cmyk.pdf` – CMYK variants when conversion succeeds. Local conversion appends `-cmyk` to the PDF filename before upload.
- `interior.html` / `cover.html` – Debug HTML snapshots.

Review artifacts in Cloud Storage before shipping to printers, especially after updating templates or caliper data.

## Paid physical order proofs

WebApp calls `POST /internal/print/order-proof` using the SGW API key. Provide UUIDs `orderId`, `runId`, and `storyId`, a `provider` of `manual` or `lulu`, and a `binding` of `paperback` or `hardcover`. Each paid proof revision gets a new run ID. Retry the same revision with the same IDs. For automatic correction of an existing standard proof, also send `previousRunId` so SGW uses that run's frozen manuscript and artwork for the same order, provider, binding, and story. The endpoint does not send emails or submit print orders.

- For a completed standard proof with a suspected manuscript mismatch, repeat the final request with `recheckOnly: true`. SGW reads the frozen source, verifies the pinned interior and cover hashes, and compares all chapters without writing any files. It tolerates a duplicated row of accented capitals at a page break only when the accents match the next line and the complete normalized manuscript matches. The response retains unrelated findings, including the original typography warning. WebApp records the recheck separately from editorial acceptance.

- For manual printing, one call returns the post-pagination CMYK interior and a CMYK cover sized from the actual interior count.
- For Lulu, the initial call returns the final full-bleed A5 interior and its page count. WebApp performs supplier preflight and obtains the binding-specific cover dimensions. Pass those numeric point values in `coverDimensions: { width, height }` in the second call. SGW returns the same interior, the single-spread cover, and the QA result. Paperback supports 32–800 pages and casewrap supports 24–800. An unsupported page count is available in the first response for WebApp's manual fallback.
- For standard interiors and paid proofs, the print template justifies chapter paragraphs. The renderer removes inline paragraph alignment before typesetting so older edits inherit the same layout. Existing pinned PDFs stay unchanged.
- Before pinning a standard interior, SGW checks the whole book and uses the existing chapter spacing search for a sparse ending. Paid proofs keep the font size and page margins, including Lulu’s mirrored gutter. SGW tries up to 12 alternative layouts and stops starting new candidates after two minutes. It converts the selected interior once and sizes the cover from that interior or Lulu’s accepted count. Recheck the final manuscript, illustrations, page geometry and typeset text margins after conversion.
- Final responses carry `pageCount`, `qaPassed`, `qaCriticalCount`, issue codes, and optional structured `findings` and `correction` metadata. Findings identify the code, severity, and when known, chapter, PDF pages and line count. `qaCriticalCount` counts blocking defects. `qaPassed` remains false while a sparse ending or unresolved typography needs staff review. The `image_below_300_ppi` warning is advisory. `correction` reports the algorithm, attempted profiles, and whether that version has a different correction available. Keep unknown critical findings blocking. Each PDF has `bucket`, `object`, `generation` (string), byte `size`, and hexadecimal `sha256`. Sign the exact object generation. [Lulu PDF settings](https://help.api.lulu.com/en/support/solutions/articles/64000254609-pdf-creation-settings)
- Temporary directories are unique per render. The source manifest records the selected story text and the immutable artwork bytes. The browser renders the order from those private objects with network requests blocked and local fonts. Source, interior, and final manifests use GCS creation preconditions. Content-addressed files live under `print-orders/{orderId}/{runId}/{provider}/{binding}/{storyId}/`. Concurrent retries converge on the elected pair. The service never updates the story-level self-print PDF pointers here.
- A private cache scoped to the order, printer format, frozen content and correction algorithm reuses the selected interior on later equivalent revisions. Proof responses always reference the copy under the current run. Bump the correction algorithm version when renderer or QA changes require the cache to be evaluated anew.
- Run the real Chromium and Ghostscript regression with `node --import tsx scripts/test-order-proof-renderer.ts` using the repo's browser and Ghostscript installation. It uses synthetic text, images and in-memory storage. It compares the rendered first chapter page with and without pasted paragraph alignment. It reproduces a 34-page PDF with two lines on page 10, verifies the corrected 33-page proof, and checks offset folios and text near the safe margin. It also renders and checks both Lulu A5 bindings with local cover-dimension fixtures. Supplier validation and submission are outside this test.
- Configure `PRINT_PROOF_BUCKET` as a dedicated private bucket, distinct from the public story assets bucket. Enable uniform bucket-level access and enforce public access prevention. Grant SGW object creation and read access, and grant the WebApp signing identity read access. Retain snapshots, elected manifests and approved PDFs together through the fulfillment/reorder period. A bucket name is required for manual and Lulu paid orders. Keep access to source snapshots limited to fulfillment operators.
- The production image installs Ghostscript, Poppler (`pdfimages`, `pdffonts`), and the sRGB profile from Debian's `icc-profiles-free`. Local Lulu renders require equivalent tools on PATH and an OS sRGB profile. Retry the same run ID after a caller timeout. SGW flattens transparency, tags RGB, sets the interior trim and bleed boxes, checks font embedding and image resolution, and runs the deterministic pagination checks on the elected PDF. Follow the [paid print fulfillment runbook](https://github.com/jacome7/Mythoria-webapp/blob/master/docs/PRINT_FULFILLMENT.md) for the protected download path, supplier sandbox and physical proof steps.
- The A5 Lulu paperback front artwork fills the front panel through the bleed and is aligned to the top centre. The back-cover logo panel reaches the left bleed edge while its logo and QR code stay inside the trim safety margin. Review the final PDF at trim size to confirm embedded lettering sits inside the safe area and important artwork survives the crop. A corrected cover requires a new proof run ID.

## Premium square proof files

For a published premium edition, the paid-order proof request carries the frozen `premiumBook` marker. Manual hardcover orders render the interior and fixed square casewrap in one call. The Lulu proof path takes the square `podPackageId`, returns the interior first and uses the supplier dimensions on the cover call. The renderer verifies the manifest identity, GCS generation and SHA-256 in private storage. Retrying the same proof run preserves its existing artifacts. A held order explicitly rebound to a corrected edition receives a new proof run ID.

New editions have 33 interior pages. Previously published 32-page editions keep their original pagination. Each page has a 630 × 630 pt media box and 612 × 612 pt trim. The Web App supplies the frozen `premiumPageCount` and validates the immutable interior with Lulu before requesting cover dimensions. It passes the accepted count as `coverPageCount` alongside the supplier's exact point dimensions on the square Lulu cover request. The renderer accepts 32 to 32, 33 to 33, and 33 to 34. It uses the accepted count for cover geometry and echoes it in the final response. The interior PDF and its `pageCount` stay at the source count. Retries use the same interior and require the same accepted count and dimensions for the cover. The Web App validates that exact cover before sending the proof.

For A5 Lulu orders, the WebApp can also pass `coverPageCount` with supplier dimensions. The renderer accepts the pinned source count or one added blank on an odd source, within the binding's page limit. It uses the accepted count for the spine band, echoes that count and preserves the source interior. A5 requests without `coverPageCount` use the source count as before.

The renderer checks text fit, complete spread pairs, font embedding and image resolution. These editions share the hardcover spine-width bracket for 24–84 pages. Verify the supplier's dimensions against the 1368 × 738 pt casewrap with an 18 pt spine and 45 pt outer wrap for each proof. [Lulu Book Creation Guide, pp. 13–14](https://assets.lulu.com/media/guides/en/lulu-book-creation-guide.pdf)

For `casewrapCompositionVersion: 1`, the PDF renderer places the back badge 84 pt inside the left and bottom edges of the centered 612 pt artwork trim. This is the placement used by cover generation and review to reserve the wordless background behind the badge. Check the complete badge and the front title against the safety, wrap and hinge guides in the supplier's template for the accepted page count. [Lulu hardcover casewrap guidance](https://help.lulu.com/en/support/solutions/articles/64000308572-creating-your-hardcover-casewrap-cover)

For `generationDesignVersion: 1`, the casewrap uses the exact title painted into the front artwork. The panels extend the outermost edge and corner colours into the wrap with a soft blur and place the unblurred square cover art at the centre. The only addition to the back illustration is a lower-left badge within trim, with the frozen style logo and the publication QR. SGW bundles its print-size derivatives of the existing Web App style logos. Stories without a matching style logo select the packaged official Mythoria logo when the generation plan freezes. Page 2 keeps its localized publication details and prints `mythoria.pt` under the publication QR. Previously published editions without the version retain their original title and synopsis overlays and technical-page wording.

The title and dedication repeat either the book's frozen custom motif or its selected fallback drawing. Custom transparent artwork is flattened onto the book's exact pastel for print. Page 33 invites the reader to create their own story and features the official Mythoria logo. A QR code opens the story wizard in the book's language. The five QR codes in `print-assets/premium-invitation` encode the same addresses validated by the published-edition contract. The logo is the Web App's `Logo_transparent_background_1024x683.png`. These assets are packaged with SGW.

Proof preparation creates private files. The Web App sends the frozen pair after payment. The production release on 25 November 2026 approved the square hardcover for manual fulfillment. Staff review the proof and arrange dispatch from the linked ticket. Lulu activation requires separate environment-specific approval and verified package configuration in the Web App. In that path, only the authenticated Admin ticket release can submit a reviewed order to Lulu.

Page 3 of the version 1 edition keeps the frozen dedication text and sets its final author line in 14-point italics alongside the 20-point dedication body. The same template creates the pinned reading preview and every PDF export. Published editions without the design version retain their existing typography.

## Premium square self-print

The owner buys the existing `selfPrinting` service from the reader or My Stories, or redeems an eligible survey reward. WebApp verifies the published manifest and stores the pin as a tagged pending queue reference in the same transaction as the debit or gift attempt. SGW checks the core request and the current owner before reserving the run, then freezes the selected edition and recipient list. The print workflow uses the reserved edition even if a correction publishes before dispatch or rendering. The successful queue reference is the Workflows execution ID.

An unconfirmed dispatch keeps the same funded request pending. A retry can reclaim an unlinked reservation after 90 seconds and uses the stored recipients. The workflow claim prevents duplicate rendering if two executions reach the run. Premium claim, completion, rendering and delivery use the SGW API key and the execution identity. The print workflow service account reads the SGW key from Secret Manager.

The exporter renders the square hardcover interior and single-spread cover, checks layout and image quality, and creates CMYK variants when requested. It writes immutable, private files to `{storyId}/premium/revisions/{revision}/self-print/{runId}/` with a checkpoint containing the exact object generations. This path has its own square QA and uses the self-print delivery lifecycle. Publication of an ebook only generates reading assets. Supplier submission and the paid proof approval gate apply to physical orders.

The completion notification signs the exact saved generations for seven days and sends the download links through Notification Engine. The SGW runtime signer needs `iam.serviceAccounts.signBlob` on its signing service account and read access to the private premium bucket. Before enabling customer access in a rollout, verify signed downloads from an actual Cloud Run revision and deploy Notification Engine's signed-link contract. If signing fails, the existing delivery status records the failure separately from completion of the export. Replaying the authenticated notification step for that run signs fresh links and preserves the delivery event identity.

## Customer PDF recovery

Standard paid self-print runs write the cover and interior to `{storyId}/print/runs/{runId}/`, including any accepted QA fix. The notification step stages the selected pair and its generation checkpoint under `{storyId}/self-print/{runId}/` in `PREMIUM_BOOK_BUCKET`. It uses attachments when the CMYK pair fits the estimated encoded message limit. Oversized pairs and RGB-only pairs use generation-bound seven-day links. Deploy Notification Engine's `standardDownloads` support before SGW.

The API-key-protected `POST /print/self-service/downloads` accepts `storyId`, `runId` and purchaser `authorId` from WebApp. It checks the completed funded request and signs the exact archived pair for five minutes. Premium recovery uses the purchased revision from the completed run and validates its saved edition before signing. Historical standard requests using mutable story-level files have no verified archive. Their customer page directs customers to the original email or support. Neither recovery path generates another PDF or dispatches print work.

For standard local printing, the interior uses A5 (148 × 210 mm) pages with zero extra bleed in the renderer's paper configuration. The cover is a single back, spine and front spread sized separately. Ask the printer to confirm trim, bleed, paper and binding against its template. A printed proof is required to assess physical quality. This format and the premium square self-print format are separate from physical-order proof and supplier templates.

## Lulu Print PDF Profile & Preflight Details

- `flattenForLulu(inputPath, outputPath, resolutionPpi = 300)` invokes Ghostscript with `-sProcessColorModel=DeviceRGB`, `-sColorConversionStrategy=RGB`, `-dSubsetFonts=true`, `-dEmbedAllFonts=true`, `-dDownsampleColorImages=true`, `-dDownsampleGrayImages=false`, `-dDownsampleMonoImages=false`, producing PDF 1.3 (`-dCompatibilityLevel=1.3`).
- `finishLuluPdf` strips `AcroForm` on the catalog and `Annots`, `ArtBox`, and `Group` dictionaries on every page (after `normalizedEntries()`), removes any `TrimBox` on covers, and enforces `TrimBox [9, 9, width - 18, height - 18]` (0.125 in bleed margin) on interiors.
- Square proof rendering uses canonical dotted `squarePackage = '0850X0850.FC.PRE.CW.080CW444.MXX'` (accepting `legacySquarePackage = '0850X0850FCPRECW080CW444MXX'`), removes spine text on square casewrap covers, and includes runtime `fonts-liberation2` + `fonts-dejavu-core` packages in `Dockerfile`. The accepted Lulu count and dimensions are pinned in `square-lulu-cover-parameters.json`. Legacy calls without `coverPageCount` continue to use `square-dimensions.json`.
