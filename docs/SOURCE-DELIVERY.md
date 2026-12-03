# Source delivery scope

This branch collects the current BrokerDesk development source on the published base 04ce93531e1ba93fbe28d1871ef17ab3f4757a12. It does not include the unpublished local parent commits.

Included: M1 import recovery and Inbox, transaction normalization, Homeowner/Condo/Tenant, vehicle/BOS/Ownership checks, current Key-in dates and Intact rules, HAB/DASH provenance fixes, signature-record advisory/manual review, Broker/Auditor history, RapidOCR adapter/launcher, NewApps ZIP and subject, and the internal opt-in persistence/Re-extract development slice with its controls left disabled by default. Normal upload, re-read and backend saving dependencies are retained.

No customer documents, databases, models, installed runtimes, machine OCR configuration, local logs or evidence packets are supplied. Binary PDF/image fixtures are omitted, including the already-published synthetic assets in the base tree; source fixtures and generators remain. The seven retired certificate/comparison/Tesseract test items are omitted. No runtime dependency is removed for those experiments.

## Local fixture preparation

Generate the P0 synthetic PDFs and expected JSON locally before the related tests:

    node --experimental-transform-types --disable-warning=ExperimentalWarning tests/helpers/generate-p0-v1.mjs

Generated PDFs and gold JSON are test data, not part of this source delivery. Some older browser/Ownership tests additionally require the separately held, explicitly synthetic asset pack. Missing assets must be reported as prerequisites, not passing tests. Real RapidOCR tests also require separately approved pinned runtime/models and process/user configuration; no recognition-time downloads are introduced.

## Evidence and limits

Before source composition, the mixed Windows working tree had a recorded 83-file, 1,096-test full pass with no failures or skips. That is not a full run of this filtered branch. Focused composition checks are recorded in the delivery report. Prior isolated real OCR, NB/PCH/CANC download and Broker/Auditor integration evidence is bounded to synthetic inputs. This is development source, not release or commercial-template acceptance.

The Worker lifetime changes preserve natural exit, bounded error cleanup and resource quarantine and retain a Windows host-native reference. The historical 0xC0000005 root cause is still unconfirmed; passing runs do not close it. No old database migration acceptance is required or claimed.
