#!/bin/bash

set -euo pipefail

usage() {
    cat <<EOF
Usage: $0 <symbol> <interval> [options]

Fetch Binance K-line raw CSV and compute technical indicators under:
  \${KLINE_DIR:-$HOME/Dropbox/Kline}/<SYMBOL>/data/raw
  \${KLINE_DIR:-$HOME/Dropbox/Kline}/<SYMBOL>/data/indicators

Arguments:
  symbol            Trading pair, e.g. ETHUSDT (case-insensitive, '/' stripped)
  interval          One of: 1m, 5m, 15m, 1h, 4h, 1d, 1w

Options:
  --start-time STR  Start time (YYYY-MM-DD HH:MM) or 0 for earliest. Default: 0
                    Only used when creating a new raw file; existing files append.
  --end-time STR    Optional upper bound (YYYY-MM-DD HH:MM). Omit for latest.
  --raw-only        Fetch raw CSV only, skip indicators
  --indicators-only Compute indicators from existing raw CSV only, skip fetch
  --raw-file PATH   Explicit raw CSV path (needed when multiple raw files match)
  --max-retries N   Retry attempts for network failures. Default: 30
  -h, --help        Show this help

Examples:
  $0 ETHUSDT 5m
  $0 BTCUSDT 1h --start-time "2020-01-01 00:00" --end-time "2021-01-01 00:00"
  $0 ETHUSDT 5m --indicators-only
EOF
}

if [ "$#" -lt 2 ]; then
    usage
    exit 1
fi

SYMBOL_INPUT="$1"
INTERVAL="$2"
shift 2

SYMBOL="$(printf '%s' "$SYMBOL_INPUT" | tr '[:lower:]' '[:upper:]' | tr -d '/')"

START_TIME="0"
END_TIME=""
MAX_RETRIES=30
DO_RAW=true
DO_INDICATORS=true
EXPLICIT_RAW_FILE=""

while [ "$#" -gt 0 ]; do
    case "$1" in
        --start-time)
            [ "$#" -ge 2 ] || { echo "Error: --start-time requires a value"; exit 1; }
            START_TIME="$2"
            shift 2
            ;;
        --end-time)
            [ "$#" -ge 2 ] || { echo "Error: --end-time requires a value"; exit 1; }
            END_TIME="$2"
            shift 2
            ;;
        --max-retries)
            [ "$#" -ge 2 ] || { echo "Error: --max-retries requires a value"; exit 1; }
            MAX_RETRIES="$2"
            shift 2
            ;;
        --raw-only)
            DO_INDICATORS=false
            shift
            ;;
        --indicators-only)
            DO_RAW=false
            shift
            ;;
        --raw-file)
            [ "$#" -ge 2 ] || { echo "Error: --raw-file requires a value"; exit 1; }
            EXPLICIT_RAW_FILE="$2"
            shift 2
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "Error: unsupported argument '$1'"
            usage
            exit 1
            ;;
    esac
done

if [ -z "$SYMBOL" ]; then
    echo "Error: symbol cannot be empty"
    exit 1
fi

if ! [[ "$SYMBOL" =~ ^[A-Z0-9]+$ ]]; then
    echo "Error: invalid symbol format: $SYMBOL (expected uppercase alphanumeric, e.g. ETHUSDT)"
    exit 1
fi

case "$INTERVAL" in
    1m|5m|15m|1h|4h|1d|1w) ;;
    *)
        echo "Error: invalid interval '$INTERVAL' (expected one of: 1m, 5m, 15m, 1h, 4h, 1d, 1w)"
        exit 1
        ;;
esac

if ! [[ "$MAX_RETRIES" =~ ^[0-9]+$ ]] || [ "$MAX_RETRIES" -lt 1 ]; then
    echo "Error: --max-retries must be a positive integer"
    exit 1
fi

PROJECT_DIR="${CRYPTO_KLINE_TOOLKIT_DIR:-}"
if [ -z "$PROJECT_DIR" ]; then
    for candidate in "$HOME/workspace/crypto-kline-toolkit" "$HOME/github/crypto-kline-toolkit"; do
        if [ -f "$candidate/pyproject.toml" ]; then
            PROJECT_DIR="$candidate"
            break
        fi
    done
fi

if [ -z "$PROJECT_DIR" ] || [ ! -f "$PROJECT_DIR/pyproject.toml" ]; then
    echo "Error: crypto-kline-toolkit project not found (set CRYPTO_KLINE_TOOLKIT_DIR)"
    exit 1
fi

if ! command -v uv >/dev/null 2>&1; then
    echo "Error: uv command not found"
    exit 1
fi

KLINE_ROOT="${KLINE_DIR:-$HOME/Dropbox/Kline}"
SYMBOL_ROOT="$KLINE_ROOT/$SYMBOL"
RAW_DIR="$SYMBOL_ROOT/data/raw"
INDICATORS_DIR="$SYMBOL_ROOT/data/indicators"

run_module() {
    (cd "$PROJECT_DIR" && uv run python -m "$@")
}

# Resolve price precision from exchangeInfo (tickSize). Also validates symbol exists.
PRECISION=""
attempt=0
while [ "$attempt" -lt "$MAX_RETRIES" ]; do
    attempt=$((attempt + 1))
    set +e
    PRECISION_OUT="$(run_module crypto_kline_toolkit.fetch_symbol_config --symbol "$SYMBOL" --field price_precision 2>&1)"
    ec=$?
    set -e
    if [ "$ec" -eq 0 ] && [[ "$PRECISION_OUT" =~ ^[0-9]+$ ]]; then
        PRECISION="$PRECISION_OUT"
        break
    fi
    case "$PRECISION_OUT" in
        *invalid_symbol*|*symbol_not_found*|*400\ Client\ Error*)
            break
            ;;
    esac
    echo "fetch_symbol_config failed (attempt $attempt/$MAX_RETRIES), retrying in 2s..." >&2
    sleep 2
done
if ! [[ "$PRECISION" =~ ^[0-9]+$ ]]; then
    echo "Error: failed to resolve price precision for $SYMBOL"
    printf '%s\n' "$PRECISION_OUT"
    exit 1
fi

RAW_FILE="$EXPLICIT_RAW_FILE"
if [ -n "$RAW_FILE" ] && [ ! -f "$RAW_FILE" ]; then
    echo "Error: raw file not found: $RAW_FILE"
    exit 1
fi

if [ -z "$RAW_FILE" ] && [ -d "$RAW_DIR" ]; then
    shopt -s nullglob
    RAW_CANDIDATES=("$RAW_DIR/${SYMBOL}_${INTERVAL}_"*.csv)
    shopt -u nullglob
    if [ "${#RAW_CANDIDATES[@]}" -gt 1 ]; then
        echo "Error: multiple raw files found for $SYMBOL $INTERVAL, pass --raw-file:"
        printf '  %s\n' "${RAW_CANDIDATES[@]}"
        exit 1
    fi
    if [ "${#RAW_CANDIDATES[@]}" -eq 1 ]; then
        RAW_FILE="${RAW_CANDIDATES[0]}"
    fi
fi

if [ "$DO_RAW" = false ] && [ -z "$RAW_FILE" ]; then
    echo "Error: no raw file found for $SYMBOL $INTERVAL under $RAW_DIR"
    exit 1
fi

LAST_FETCH_OUTPUT=""

run_fetch_until_success() {
    local mode="$1"
    local attempt=0
    local out=""
    local ec=0
    local -a args

    while [ "$attempt" -lt "$MAX_RETRIES" ]; do
        attempt=$((attempt + 1))
        if [ "$mode" = "seed" ]; then
            args=(--symbol "$SYMBOL" --interval "$INTERVAL" --start_time "$START_TIME" --output_dir "$RAW_DIR")
        else
            args=(--symbol "$SYMBOL" --interval "$INTERVAL" --append_csv "$RAW_FILE" --loop --max-iterations 100000)
        fi
        if [ -n "$END_TIME" ]; then
            args+=(--end_time "$END_TIME")
        fi

        set +e
        out="$(run_module crypto_kline_toolkit.fetch_Kline_data "${args[@]}" 2>&1)"
        ec=$?
        set -e

        if [ "$ec" -eq 0 ]; then
            printf '%s\n' "$out" | tail -n 15 >&2
            LAST_FETCH_OUTPUT="$out"
            return 0
        fi

        printf '%s\n' "$out" | tail -n 5 >&2
        case "$out" in
            *missing_start_time*|*missing_end_time*|*parameter_error*|*malformed_time*|*invalid_symbol*|*symbol_not_found*|*symbol_not_tradable*|*invalid_payload*|*400\ Client\ Error*)
                return "$ec"
                ;;
        esac

        echo "fetch failed (attempt $attempt/$MAX_RETRIES), retrying in 3s..." >&2
        sleep 3
    done

    echo "Error: fetch failed after $MAX_RETRIES attempts" >&2
    return 1
}

if [ "$DO_RAW" = true ]; then
    mkdir -p "$RAW_DIR"

    if [ -n "$RAW_FILE" ] && [ -f "$RAW_FILE" ]; then
        echo "Existing raw file found, appending new bars: $RAW_FILE" >&2
        run_fetch_until_success append
    else
        echo "Fetching raw K-line: symbol=$SYMBOL interval=$INTERVAL start=$START_TIME" >&2
        run_fetch_until_success seed

        OUTPUT_PATH=""
        while IFS= read -r line; do
            case "$line" in
                run_summary*output=*) OUTPUT_PATH="${line#*output=}" ;;
            esac
        done <<< "$LAST_FETCH_OUTPUT"

        if [ -z "$OUTPUT_PATH" ] || [ ! -f "$OUTPUT_PATH" ]; then
            echo "Error: no raw file created (no K-line data returned for the requested range)"
            exit 1
        fi
        RAW_FILE="$OUTPUT_PATH"

        run_fetch_until_success append
    fi
fi

if [ "$DO_INDICATORS" = true ]; then
    if [ -z "$RAW_FILE" ] || [ ! -f "$RAW_FILE" ]; then
        echo "Error: raw file missing, cannot compute indicators"
        exit 1
    fi
    mkdir -p "$INDICATORS_DIR"
    echo "Generating indicators: precision=$PRECISION output_dir=$INDICATORS_DIR" >&2
    run_module crypto_kline_toolkit.gen_Kline_indicators "$RAW_FILE" \
        --price-precision "$PRECISION" \
        --output-dir "$INDICATORS_DIR" >&2 || {
        echo "Error: indicator generation failed"
        exit 1
    }

    base_name="$(basename "$RAW_FILE" .csv)"
    INDICATORS_FILE="$INDICATORS_DIR/${base_name}_indicators.csv"
else
    INDICATORS_FILE=""
fi

echo "symbol=$SYMBOL"
echo "interval=$INTERVAL"
echo "price_precision=$PRECISION"
echo "raw_file=$RAW_FILE"
if [ -n "$INDICATORS_FILE" ]; then
    echo "indicators_file=$INDICATORS_FILE"
fi
