{# 経路タイルのファイルの記録を型付けする #}

select
    name,
    sha256,
    bytes,
    cast(osm_timestamp as timestamptz) as osm_timestamp,
    source_url
from {{ ref('raw_tiles') }}
