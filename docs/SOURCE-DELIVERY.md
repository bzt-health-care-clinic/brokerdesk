# Source delivery scope

This branch collects the current BrokerDesk development source on the published base 04ce93531e1ba93fbe28d1871ef17ab3f4757a12. It does not include the unpublished local parent commits.

Included: M1 import recovery and Inbox, transaction normalization, Homeowner/Condo/Tenant, vehicle/BOS/Ownership checks, current Key-in dates and Intact rules, HAB/DASH provenance fixes, signature-record advisory/manual review, Broker/Auditor history, RapidOCR adapter/launcher, NewApps ZIP and subject, and the internal opt-in persistence/Re-extract development slice with its controls left disabled by default. Normal upload, re-read and backend saving dependencies are retained.

No customer documents, databases, models, installed runtimes, machine OCR configuration, local logs or evidence packets are supplied. Binary PDF/image fixtures are omitted, including the already-published synthetic assets in the base tree; source fixtures and generators remain. The seven retired certificate/comparison/Tesseract test items are omitted. No runtime dependency is removed for those experiments.

## Local fixture preparation

Generate the P0 synthetic PDFs and expected JSON locally before the related tests:

    npm run test:fixtures

This prepares P0 PDFs/gold, a separately identified six-page DASH replacement, two OCR PNGs, and all eight A-E browser inputs. They are authored from fictional source text and independent expected semantics, never from parser output or unidentified PDFs. Original archive byte identity is not claimed. Generated assets stay ignored and are not part of the source delivery.

Run the text-layer contract with:

    node --experimental-transform-types tests/searchable-pdf-fixtures.ts

Run all five headless Windows browser scenarios with:

    node --experimental-transform-types tests/browser-acceptance.mjs

The harness starts the ordinary local launcher against fresh isolated storage and requires real RapidOCR. Positive OCR is never stubbed; the declared provider-failure scenario alone uses a fixed failure response. Explicit --scenario=A through --scenario=E selects a focused rerun and is recorded in its report. Default execution includes all five.

See [OCR CI prerequisites](OCR-CI-PREREQUISITES.md) for the generic Windows dependency hash lock, pinned models and the remaining hosted-runner provisioning decision. The application performs no recognition-time provisioning or downloads.

## Evidence and limits

Before source composition, the mixed Windows working tree had a recorded 83-file, 1,096-test full pass with no failures or skips. That is not a full run of this filtered branch. Focused composition checks are recorded in the delivery report. Prior isolated real OCR, NB/PCH/CANC download and Broker/Auditor integration evidence is bounded to synthetic inputs. This is development source, not release or commercial-template acceptance.

The Worker lifetime changes preserve natural exit, bounded error cleanup and resource quarantine and retain a Windows host-native reference. The historical 0xC0000005 root cause is still unconfirmed; passing runs do not close it. No old database migration acceptance is required or claimed.
