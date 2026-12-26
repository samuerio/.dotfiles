---
name: gen-kline-data
description: "Fetch Binance K-line raw CSV for a symbol and interval, then compute BOLL/MACD/KDJ/RSI indicators into ~/Dropbox/Kline/<SYMBOL>/data/{raw,indicators}. Use when user asks to generate, download, update, or backfill K-line data or indicator CSV for crypto pairs (e.g. ETHUSDT 5m, BTCUSDT 1h)."
---

# Gen Kline Data

Fetch full-history Binance K-line data and compute technical indicators for one symbol + interval under `~/Dropbox/Kline`.

## Quick Start

```bash
bash ~/.agents/skills/gen-kline-data/gen_kline_data.sh ETHUSDT 5m
bash ~/.agents/skills/gen-kline-data/gen_kline_data.sh BTCUSDT 1h --start-time "2020-01-01 00:00" --end-time "2021-01-01 00:00"
bash ~/.agents/skills/gen-kline-data/gen_kline_data.sh ETHUSDT 5m --indicators-only
```

## Inputs

| Field | Required | Default | Notes |
|---|---|---|---|
| `symbol` | yes | - | Normalize to uppercase alphanumeric (`eth/usdt` -> `ETHUSDT`) |
| `interval` | yes | - | One of `1m 5m 15m 1h 4h 1d 1w` |
| `start_time` | no | `0` | `0` means earliest available bar; or `YYYY-MM-DD HH:MM` (local time) |
| `end_time` | no | none | Omitted => no upper bound, fetch to latest (local time) |
| mode | no | both | `--raw-only` or `--indicators-only` |

Ask only for missing required fields (`symbol`, `interval`). Do not guess interval; a full 5m backfill takes ~20 minutes.

## SOP

1. Normalize `symbol`; validate `interval`.
2. Run `gen_kline_data.sh` once with all inputs.
3. Report the printed artifact paths (`raw_file`, `indicators_file`), `price_precision`, and status.

## Script Behavior

- Resolves `price_precision` via `fetch_symbol_config` (from `tickSize`) and passes it to `gen_Kline_indicators`; never hardcode precision.
- Raw CSV location: `${KLINE_DIR:-$HOME/Dropbox/Kline}/<SYMBOL>/data/raw/<SYMBOL>_<interval>_<firstOpenTime>.csv`
- Indicators CSV location: `.../data/indicators/<same base>_indicators.csv`
- If a matching raw file already exists, appends incrementally from its last bar (ignores `--start-time`). To start fresh, delete the existing raw file first.
- New raw fetch: one seed page at `start_time`, then `--loop --append_csv` until no more data.
- Retries network failures (TLS EOF, timeout) up to `--max-retries`; aborts on deterministic parameter/symbol errors.
- Indicator semantics: BOLL(20,2), MACD(12,26,9), KDJ(9,3,3, Binance-aligned: first 8 bars blank, K/D seed 50/50, RSV=0 when 9-bar range is 0, J not clamped), RSI(6) clipped 0-100. Volume is not rounded.

## Constraints

- Runs inside the `crypto-kline-toolkit` project via `uv` (auto-detected at `$HOME/workspace/crypto-kline-toolkit`, override with `CRYPTO_KLINE_TOOLKIT_DIR`).
- Requires network access to `api.binance.com`.
- Does not run `make check`, does not commit, does not modify code.
