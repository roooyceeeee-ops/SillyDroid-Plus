#!/usr/bin/env bash
set -euo pipefail

# Stage Contract: 4/4 APK Assembly Helper (Offline Bundled Starter Extensions)
# Responsibilities:
# - Read bundledStarterExtensions from sillydroid-build-config.json.
# - Shallow-clone and cache each starter extension into the Stage 4 build cache.
# - Copy clean extension trees (without .git) into the staged Android project's extensions/ directory,
#   annotating manifest.json with sillydroid_bundle_category="starter" and sillydroid_origin_url.
# Must not:
# - Modify Stage 1/2/3 artifacts or touch upstream server-source.zip.

config_path=''
cache_root=''
target_extensions_dir=''
refresh_cache='0'
allow_offline_skip='0'

usage() {
    cat <<'EOF'
Usage: sync-bundled-starter-extensions.sh --config <sillydroid-build-config.json> --cache-root <dir> --target-dir <android-project/extensions> [--refresh] [--allow-offline-skip]
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --config)
            config_path="$2"
            shift 2
            ;;
        --cache-root)
            cache_root="$2"
            shift 2
            ;;
        --target-dir)
            target_extensions_dir="$2"
            shift 2
            ;;
        --refresh)
            refresh_cache='1'
            shift
            ;;
        --allow-offline-skip)
            allow_offline_skip='1'
            shift
            ;;
        --help|-h)
            usage
            exit 0
            ;;
        *)
            echo "Unsupported argument: $1" >&2
            usage >&2
            exit 1
            ;;
    esac
done

if [[ -z "$config_path" || -z "$cache_root" || -z "$target_extensions_dir" ]]; then
    usage >&2
    exit 1
fi

if [[ ! -f "$config_path" ]]; then
    echo "Starter extensions config not found: $config_path" >&2
    exit 0
fi

command -v python3 >/dev/null 2>&1 || { echo "python3 is required to sync bundled starter extensions." >&2; exit 1; }
command -v git >/dev/null 2>&1 || { echo "git is required to sync bundled starter extensions." >&2; exit 1; }

mkdir -p "$cache_root" "$target_extensions_dir"

entries_tsv="$(python3 - "$config_path" <<'PY'
import json
import pathlib
import sys

config_path = pathlib.Path(sys.argv[1])
data = json.loads(config_path.read_text(encoding="utf-8"))
items = data.get("bundledStarterExtensions") or []
if not isinstance(items, list):
    raise SystemExit(0)

for entry in items:
    if not isinstance(entry, dict):
        continue
    folder = str(entry.get("folderName") or "").strip()
    display = str(entry.get("displayName") or folder).strip()
    url = str(entry.get("repositoryUrl") or "").strip()
    ref = str(entry.get("ref") or "").strip() or "-"
    auto_install = "true" if entry.get("autoInstallOnFirstBoot", True) else "false"
    if not folder or not url:
        continue
    print("\t".join([folder, display, url, ref, auto_install]))
PY
)"

if [[ -z "$entries_tsv" ]]; then
    echo "[starter-extensions] No bundledStarterExtensions configured; skipping."
    exit 0
fi

while IFS=$'\t' read -r folder_name display_name repo_url repo_ref auto_install; do
    [[ -z "$folder_name" ]] && continue
    [[ "$repo_ref" == '-' ]] && repo_ref=''
    cached_dir="$cache_root/$folder_name"
    target_dir="$target_extensions_dir/$folder_name"

    if [[ "$refresh_cache" == '1' ]]; then
        rm -rf "$cached_dir"
    fi

    if [[ ! -f "$cached_dir/manifest.json" ]]; then
        rm -rf "$cached_dir"
        echo "[starter-extensions] Cloning $display_name ($repo_url)..."
        clone_ok='1'
        if [[ -n "$repo_ref" ]]; then
            if ! git clone --depth 1 --branch "$repo_ref" "$repo_url" "$cached_dir" 2>/dev/null; then
                if ! git clone "$repo_url" "$cached_dir" || ! git -C "$cached_dir" checkout "$repo_ref"; then
                    clone_ok='0'
                fi
            fi
        else
            if ! git clone --depth 1 "$repo_url" "$cached_dir"; then
                clone_ok='0'
            fi
        fi

        if [[ "$clone_ok" != '1' || ! -f "$cached_dir/manifest.json" ]]; then
            rm -rf "$cached_dir"
            if [[ "$allow_offline_skip" == '1' ]]; then
                echo "[starter-extensions] WARNING: Failed to fetch $display_name; skipping because --allow-offline-skip is set." >&2
                continue
            fi
            echo "[starter-extensions] ERROR: Failed to fetch starter extension $display_name ($repo_url)." >&2
            exit 1
        fi
    else
        echo "[starter-extensions] Reusing cached $display_name: $cached_dir"
    fi

    rm -rf "$target_dir"
    mkdir -p "$target_dir"
    (
        cd "$cached_dir"
        tar --exclude='./.git' --exclude='./.github' -cf - .
    ) | tar -xf - -C "$target_dir"

    python3 - "$target_dir/manifest.json" "$display_name" "$repo_url" "$auto_install" <<'PY'
import json
import pathlib
import sys

manifest_path = pathlib.Path(sys.argv[1])
display_name = sys.argv[2]
repo_url = sys.argv[3]
auto_install = sys.argv[4].lower() == "true"

payload = json.loads(manifest_path.read_text(encoding="utf-8"))
if not str(payload.get("display_name") or "").strip():
    payload["display_name"] = display_name
payload["sillydroid_bundle_category"] = "starter"
payload["sillydroid_origin_url"] = repo_url
payload["sillydroid_auto_install"] = auto_install
manifest_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
    echo "[starter-extensions] Staged offline extension: $folder_name"
done <<< "$entries_tsv"
