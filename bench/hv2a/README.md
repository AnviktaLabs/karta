# HV2A · Hinglish Voice-to-Action

The [v0 dataset card](HV2A_v0.md) describes 25 benchmark tasks, the text intent pool and the audio manifests. The repository contains manifests and evaluation results. Audio files and downloaded datasets stay on the machine running the evaluation.

## Inspect the benchmark

Run the following commands from the repository root in PowerShell. The dry run prints the dataset download plan without fetching data.

```powershell
python bench/hv2a/scripts/download_datasets.py --dry-run
```

- [Benchmark tasks](manifests/hv2a_v0_benchmark.jsonl) and [release checksums](manifests/hv2a_v0_release.json)
- [Speech recognition results](reports/asr-bakeoff-report.md)
- [Local model comparison](reports/local-model-bakeoff-report.md)

## Set up a local evaluation

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r bench/hv2a/requirements.txt
```

See [dataset attribution and access requirements](ATTRIBUTION.md) before downloading. Some datasets require accepting terms and signing in with `hf auth login`.

```powershell
.\.venv\Scripts\python.exe bench/hv2a/scripts/download_datasets.py --dataset massive
.\.venv\Scripts\python.exe bench/hv2a/scripts/download_datasets.py --dataset mucs,lahaja,indicvoices,kathbath
```

The [text generator](generators/generate_hinglish_intents.py) accepts `--massive-jsonl bench/hv2a/data/massive-hi-IN/data/hi-IN.jsonl` for downloaded Hindi seeds. Regenerating manifests can change the frozen release. See the [dataset card](HV2A_v0.md) for audio preparation and checksum verification before running `.\.venv\Scripts\python.exe -m pytest bench/hv2a/`.

[CC BY 4.0](../../LICENSE-DATA) covers Karta-authored manifests, Hinglish rewrites and evaluation outputs. [Apache-2.0](../../LICENSE) covers scripts and generators.
