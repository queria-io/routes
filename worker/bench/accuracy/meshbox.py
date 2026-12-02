from shapely import box
def mesh_box(code):
    """JIS X 0410 の 250m メッシュ (10 桁) の範囲"""
    lat = int(code[0:2]) / 1.5 + int(code[4]) / 12 + int(code[6]) / 120
    lng = int(code[2:4]) + 100 + int(code[5]) / 8 + int(code[7]) / 80
    q2, q4 = int(code[8]) - 1, int(code[9]) - 1
    lat += (q2 // 2) / 240 + (q4 // 2) / 480
    lng += (q2 % 2) / 160 + (q4 % 2) / 320
    return box(lng, lat, lng + 1 / 320, lat + 1 / 480)
