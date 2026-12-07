#!/bin/sh
# 経路タイルを、data.queria.io から自分の R2 バケットに写す (README.md のセルフホスト)。
# 引数はそのまま fdl mirror に渡す (--prune など)
set -e
bucket="${R2_BUCKET:-routes-data}"
dataset=queria/routes
uvx --from 'fdl-cli[s3]>=0.45.1' fdl mirror "https://data.queria.io/datasets/$dataset/" "s3://$bucket/datasets/$dataset/" "$@"
