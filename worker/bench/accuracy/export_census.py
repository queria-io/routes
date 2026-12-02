"""比べる範囲の町丁目 (境界・人口・世帯・年齢 3 区分) と 250m メッシュの国勢調査を Parquet に書き出す。
Queria の e_stat と area_profile を queria の CLI (PyPI の queria) で読む。引数: 出力のディレクトリ"""
import sys
import queria

out = sys.argv[1]
W, S, E, N = 139.25, 35.55, 139.55, 35.78
con = queria.connect()
con.attach("e_stat")
# trade_area_small_areas と同じく 9 桁と 11 桁の町丁目を使う
con.sql(f"""COPY (
  SELECT key_code, city_name, area_name, jinko, setai, ST_AsWKB(geometry) AS wkb
  FROM e_stat.boundary.small_area
  WHERE LENGTH(key_code) IN (9, 11) AND x_code BETWEEN {W} AND {E} AND y_code BETWEEN {S} AND {N}
) TO '{out}/small_area.parquet'""")
# 0170: 15 歳未満、0180: 15〜64 歳、0190: 65 歳以上
con.sql(f"""COPY (
  SELECT area, cat01, value FROM e_stat.census.census_small_area_age
  WHERE area IN (SELECT key_code FROM '{out}/small_area.parquet') AND cat01 IN ('0170', '0180', '0190')
) TO '{out}/small_area_age.parquet'""")
# area_profile は自分の読む e_stat のバージョンを持つので、別の接続で開く
con = queria.connect()
con.attach("area_profile")
con.sql(f"""COPY (
  SELECT mesh_code, census_population, census_households, census_population_under_15,
    census_population_15_64, census_population_65_over, is_suppressed
  FROM area_profile.profile.mesh_250m WHERE mesh_code LIKE '5339%'
) TO '{out}/mesh_250m.parquet'""")
