# Read Frog

A browser extension that translates webpages and video subtitles. The language below covers the translation pipeline shared by both surfaces.

## Language

### Translation pipeline

**Request identity** (请求身份):
Everything that makes two translation requests the same request: the text, language pair, prompt context, and provider-set identity. One concept with surface-specific variants (webpage, subtitles) from which the cache hash and the batch key are derived.
_Avoid_: cache key, hash, dedup key (each names one derivative, not the concept)

**Intake** (请求接入):
The point where a translation request from a content script enters the background: cache check, queue admission, and result caching.
_Avoid_: handler, queue setup

**Failover** (provider 故障转移):
Moving a translation to the next provider in a feature's provider list when the current one refuses, parking the refuser so later requests land elsewhere.
_Avoid_: retry (a retry repeats on the same provider; failover moves to another)

**Cooldown** (冷却):
The parked state of a provider that recently refused, during which provider rotation skips it.
_Avoid_: backoff (backoff delays one request; cooldown parks a provider)

**Batch** (批量):
One provider request composed of several translation items that share a request identity, answered with one result per item.
_Avoid_: group, bundle

**Staleness** (陈旧):
The state of a translated source whose host text changed after translation, detected from host mutation records and repaired by the budgeted retranslation loop in the page-translation control pipeline.
_Avoid_: dirty node, changed paragraph (each names one detection detail, not the concept)
