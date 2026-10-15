# -*- coding: utf-8 -*-
"""
Сборка объёмной модели варианта посадки в Blender без окна.

Запуск сервером платформы (services/volume/blender.js):
    blender -b --factory-startup --python build.py -- <payload.json> <папка результата>

Скрипт НИЧЕГО не считает: все полигоны, высоты и положения рёбер уже посчитаны
кодом платформы (services/volume/spec.js) и лежат в payload. Здесь они только
выдавливаются в тела, получают материалы, свет и камеры, затем рендерятся
(Cycles на CPU — работает и на сервере без видеокарты) и выгружаются в glTF,
OBJ и .blend. Любой сбой — ненулевой код выхода и текст причины в stderr.

Проверено на Blender 3.4; API, которые менялись в 4.x (имена входов
Principled BSDF, экспорт OBJ), берутся с запасным вариантом.
"""
import json
import math
import os
import sys
import time

import bpy
import bmesh
from mathutils import Matrix, Vector

T0 = time.time()


def log(msg):
    print(f"[volume] {msg}", flush=True)


def fail(msg, code=2):
    print(f"[volume] ОШИБКА: {msg}", file=sys.stderr, flush=True)
    sys.exit(code)


# ---------------------------------------------------------------- аргументы

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
if len(argv) < 2:
    fail("нужны два аргумента: payload.json и папка результата")
PAYLOAD_PATH, OUT_DIR = argv[0], argv[1]
try:
    with open(PAYLOAD_PATH, "r", encoding="utf-8") as fh:
        P = json.load(fh)
except Exception as exc:  # noqa: BLE001
    fail(f"payload не прочитан: {exc}")
os.makedirs(OUT_DIR, exist_ok=True)

B = P.get("building") or {}
C = P.get("context") or {}
R = P.get("render") or {}
FACADE = B.get("facade") or {}
SLAB = float(B.get("slabM") or 0.3)

# ---------------------------------------------------------------- сцена

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.unit_settings.system = "METRIC"
scene.unit_settings.scale_length = 1.0

STATS = {"objects": 0, "vertices": 0, "faces": 0, "ribs": 0, "floors": 0, "contextBuildings": 0}


def material(name, rgb, roughness=0.6, metallic=0.0, transmission=0.0, alpha=1.0):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    if bsdf is None:
        return mat
    inputs = bsdf.inputs
    inputs["Base Color"].default_value = (rgb[0], rgb[1], rgb[2], 1.0)
    inputs["Roughness"].default_value = roughness
    inputs["Metallic"].default_value = metallic
    if transmission > 0:
        # 3.x — «Transmission», 4.x — «Transmission Weight»
        for key in ("Transmission", "Transmission Weight"):
            if key in inputs:
                inputs[key].default_value = transmission
                break
    if alpha < 1.0:
        inputs["Alpha"].default_value = alpha
        try:
            mat.blend_method = "BLEND"
        except Exception:  # noqa: BLE001 — в новых версиях поля нет
            pass
    return mat


MAT = {
    "slab": material("Перекрытие", (0.86, 0.84, 0.80), 0.7),
    "glass": material("Остекление", (0.55, 0.72, 0.82), 0.08, 0.0, 0.9, 0.35),
    "wall": material("Стена", (0.90, 0.88, 0.84), 0.75),
    "rib": material("Ребро фасада", (0.93, 0.92, 0.90), 0.4, 0.1),
    "core": material("Ядро", (0.72, 0.68, 0.62), 0.8),
    "parapet": material("Парапет", (0.80, 0.78, 0.74), 0.7),
    "ground": material("Площадка", (0.66, 0.65, 0.60), 0.95),
    "parcel": material("Граница ЗУ", (0.30, 0.24, 0.16), 0.9),
    "context": material("Существующее строение", (0.66, 0.64, 0.60), 0.85),
    "road": material("Проезд", (0.52, 0.52, 0.50), 0.9),
    "zone": material("Зона ограничений", (0.85, 0.28, 0.22), 0.9, 0.0, 0.0, 0.35),
    "buildable": material("Допустимая территория", (0.45, 0.70, 0.40), 0.9, 0.0, 0.0, 0.30),
}

COLL = bpy.data.collections.new("Объём варианта")
scene.collection.children.link(COLL)
CTX_COLL = bpy.data.collections.new("Окружение")
scene.collection.children.link(CTX_COLL)


def link(ob, coll=COLL):
    coll.objects.link(ob)
    STATS["objects"] += 1
    me = ob.data
    STATS["vertices"] += len(me.vertices)
    STATS["faces"] += len(me.polygons)


def mesh_object(name, bm, mat, coll=COLL):
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bmesh.ops.triangulate(bm, faces=bm.faces[:])  # вогнутые n-угольники — в треугольники до экспорта
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    me.materials.append(mat)
    ob = bpy.data.objects.new(name, me)
    link(ob, coll)
    return ob


def prism(name, poly, z0, z1, mat, coll=COLL):
    """Выдавливание многоугольника (список [x, y]) от z0 до z1."""
    if not poly or len(poly) < 3 or z1 <= z0:
        return None
    bm = bmesh.new()
    verts = [bm.verts.new((float(x), float(y), float(z0))) for x, y in poly]
    try:
        face = bm.faces.new(verts)
    except ValueError:
        bm.free()
        log(f"пропущен вырожденный контур «{name}»")
        return None
    res = bmesh.ops.extrude_face_region(bm, geom=[face])
    top = [g for g in res["geom"] if isinstance(g, bmesh.types.BMVert)]
    bmesh.ops.translate(bm, vec=(0.0, 0.0, float(z1 - z0)), verts=top)
    return mesh_object(name, bm, mat, coll)


def ring(name, poly, thickness, z0, z1, mat, coll=COLL):
    """Кольцо по контуру (парапет, обводка границы): контур минус его inset."""
    if not poly or len(poly) < 3 or z1 <= z0:
        return None
    bm = bmesh.new()
    verts = [bm.verts.new((float(x), float(y), float(z0))) for x, y in poly]
    try:
        face = bm.faces.new(verts)
    except ValueError:
        bm.free()
        return None
    # нормаль грани обязана быть посчитана ДО inset_region: без неё он
    # возвращает ноль граней, и кольцо (парапет, граница участка) пропадало молча
    bm.normal_update()
    if face.normal.z < 0:
        bmesh.ops.reverse_faces(bm, faces=[face])
        bm.normal_update()
    res = bmesh.ops.inset_region(bm, faces=[face], thickness=float(thickness), use_even_offset=True, use_boundary=True)
    if not res["faces"]:
        bm.free()
        log(f"кольцо «{name}» не построено: inset не дал граней")
        return None
    inner = [f for f in bm.faces if f is face]
    bmesh.ops.delete(bm, geom=inner, context="FACES")
    faces = [f for f in bm.faces]
    res2 = bmesh.ops.extrude_face_region(bm, geom=faces)
    top = [g for g in res2["geom"] if isinstance(g, bmesh.types.BMVert)]
    bmesh.ops.translate(bm, vec=(0.0, 0.0, float(z1 - z0)), verts=top)
    return mesh_object(name, bm, mat, coll)


def ribs_object(ribs):
    """Все рёбра фасада — одним телом: сотни отдельных объектов тормозят и экспорт, и вьювер."""
    if not ribs:
        return None
    bm = bmesh.new()
    for r in ribs:
        w = float(r.get("widthM") or 0.25)
        d = float(r.get("depthM") or 0.6)
        h = float(r["z1"]) - float(r["z0"])
        if h <= 0:
            continue
        res = bmesh.ops.create_cube(bm, size=1.0)
        vs = res["verts"]
        bmesh.ops.scale(bm, vec=(w, d, h), verts=vs)
        bmesh.ops.rotate(bm, cent=(0, 0, 0), matrix=Matrix.Rotation(math.radians(float(r.get("angleDeg") or 0)), 3, "Z"), verts=vs)
        bmesh.ops.translate(bm, vec=(float(r["x"]), float(r["y"]), float(r["z0"]) + h / 2.0), verts=vs)
        STATS["ribs"] += 1
    return mesh_object("Рёбра фасада", bm, MAT["rib"])


# ---------------------------------------------------------------- здание

floors = B.get("floors") or []
if not floors:
    fail("в payload нет этажей")
facade_type = FACADE.get("type") or "ribs"

for f in floors:
    z0, z1, poly = float(f["z0"]), float(f["z1"]), f["polygon"]
    idx = int(f.get("index") or 0)
    # перекрытие этажа
    prism(f"Перекрытие {idx}", poly, z0, min(z0 + SLAB, z1), MAT["slab"])
    body_z0 = min(z0 + SLAB, z1)
    if facade_type == "flat":
        prism(f"Этаж {idx} (стены)", poly, body_z0, z1, MAT["wall"])
    else:
        # витражный объём между перекрытиями, чуть внутри контура
        prism(f"Этаж {idx} (остекление)", poly, body_z0, z1, MAT["glass"])
    STATS["floors"] += 1

top_floor = floors[-1]
prism("Кровля", top_floor["polygon"], float(top_floor["z1"]), float(top_floor["z1"]) + SLAB, MAT["slab"])

parapet = B.get("parapet")
if parapet:
    z0 = float(parapet["z0"]) + SLAB
    ring("Парапет", parapet["polygon"], 0.3, z0, float(parapet["z1"]) + SLAB, MAT["parapet"])

core = B.get("core")
if core:
    prism("Ядро (лестницы и лифты)", core["polygon"], float(core["z0"]), float(core["z1"]), MAT["core"])

if facade_type == "ribs":
    ribs_object(B.get("ribs") or [])

# ---------------------------------------------------------------- окружение

all_pts = [tuple(p) for p in (B.get("footprint") or [])]
if C.get("parcel"):
    all_pts += [tuple(p) for p in C["parcel"]]
    ring("Граница участка", C["parcel"], 0.6, 0.0, 0.25, MAT["parcel"], CTX_COLL)
for i, bld in enumerate(C.get("buildings") or []):
    h = float(bld.get("heightM") or 6.0)
    prism(f"Существующее {i + 1}", bld["polygon"], 0.0, h, MAT["context"], CTX_COLL)
    all_pts += [tuple(p) for p in bld["polygon"]]
    STATS["contextBuildings"] += 1
for i, rd in enumerate(C.get("roads") or []):
    prism(f"Проезд {i + 1}", rd["polygon"], 0.0, 0.03, MAT["road"], CTX_COLL)
for i, zn in enumerate(C.get("zones") or []):
    prism(f"Зона ограничений {i + 1}", zn["polygon"], 0.0, 0.05, MAT["zone"], CTX_COLL)
for i, bl in enumerate(C.get("buildable") or []):
    prism(f"Допустимая территория {i + 1}", bl, 0.0, 0.02, MAT["buildable"], CTX_COLL)

xs = [p[0] for p in all_pts] or [0.0]
ys = [p[1] for p in all_pts] or [0.0]
minx, maxx, miny, maxy = min(xs), max(xs), min(ys), max(ys)
span = max(maxx - minx, maxy - miny, 10.0)
cx, cy = (minx + maxx) / 2.0, (miny + maxy) / 2.0
height = float(B.get("totalHeightM") or 10.0)

# площадка: большой лист под всем
pad = span * 0.6
ground = [(minx - pad, miny - pad), (maxx + pad, miny - pad), (maxx + pad, maxy + pad), (minx - pad, maxy + pad)]
prism("Площадка", ground, -0.3, -0.01, MAT["ground"], CTX_COLL)

# ---------------------------------------------------------------- свет и камеры

sun_data = bpy.data.lights.new("Солнце", type="SUN")
sun_data.energy = 2.2
sun_data.angle = math.radians(6.0)
sun = bpy.data.objects.new("Солнце", sun_data)
sun.rotation_euler = (math.radians(52.0), 0.0, math.radians(35.0))
scene.collection.objects.link(sun)

world = bpy.data.worlds.new("Небо")
world.use_nodes = True
bg = world.node_tree.nodes.get("Background")
if bg:
    bg.inputs[0].default_value = (0.82, 0.85, 0.90, 1.0)
    bg.inputs[1].default_value = 0.55
scene.world = world


def look_at(ob, target):
    direction = Vector(target) - ob.location
    ob.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def camera(name, location, target, ortho_scale=None, lens=40.0):
    cam = bpy.data.cameras.new(name)
    if ortho_scale:
        cam.type = "ORTHO"
        cam.ortho_scale = ortho_scale
    else:
        cam.lens = lens
    cam.clip_end = 10000.0
    ob = bpy.data.objects.new(name, cam)
    ob.location = Vector(location)
    look_at(ob, target)
    scene.collection.objects.link(ob)
    return ob


target = (cx, cy, height * 0.35)
diag = math.hypot(span, span)
iso_dist = diag * 2.5 + height * 2
iso_cam = camera("Изометрия", (cx + iso_dist * 0.5774, cy - iso_dist * 0.5774, height * 0.35 + iso_dist * 0.5774), target,
                 ortho_scale=max(span * 1.25, height * 2.0))
persp_dist = span * 1.05 + height * 1.0
persp_cam = camera("Перспектива", (cx + persp_dist * 0.78, cy - persp_dist * 0.78, height * 0.8 + persp_dist * 0.42), target, lens=35.0)

# ---------------------------------------------------------------- рендер

scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = int(R.get("samples") or 32)
scene.cycles.use_adaptive_sampling = True
try:
    scene.cycles.use_denoising = True
except Exception:  # noqa: BLE001
    pass
scene.render.resolution_x = int(R.get("width") or 1400)
scene.render.resolution_y = int(R.get("height") or 950)
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
scene.render.film_transparent = False
try:
    scene.view_settings.view_transform = "Standard"
except Exception:  # noqa: BLE001
    pass

FILES = {}
TIMES = {}


def render_to(cam, filename):
    scene.camera = cam
    path = os.path.join(OUT_DIR, filename)
    scene.render.filepath = path
    t = time.time()
    try:
        bpy.ops.render.render(write_still=True)
    except Exception as exc:  # noqa: BLE001
        # шумоподавитель бывает недоступен на сборке без OIDN — повторяем без него
        log(f"рендер «{filename}» не удался ({exc}), повтор без шумоподавления")
        try:
            scene.cycles.use_denoising = False
        except Exception:  # noqa: BLE001
            pass
        bpy.ops.render.render(write_still=True)
    TIMES[filename] = round(time.time() - t, 2)
    FILES[filename] = os.path.getsize(path)
    log(f"рендер {filename}: {TIMES[filename]} с")


render_to(iso_cam, "iso.png")
if R.get("persp", True):
    render_to(persp_cam, "persp.png")

# ---------------------------------------------------------------- экспорт

glb = os.path.join(OUT_DIR, "model.glb")
t = time.time()
bpy.ops.export_scene.gltf(filepath=glb, export_format="GLB", export_apply=True, export_cameras=False, export_lights=False)
TIMES["model.glb"] = round(time.time() - t, 2)
FILES["model.glb"] = os.path.getsize(glb)
log(f"экспорт glTF: {TIMES['model.glb']} с")

obj = os.path.join(OUT_DIR, "model.obj")
t = time.time()
try:
    bpy.ops.wm.obj_export(filepath=obj, export_materials=True)
except AttributeError:
    bpy.ops.export_scene.obj(filepath=obj)
TIMES["model.obj"] = round(time.time() - t, 2)
FILES["model.obj"] = os.path.getsize(obj)
if os.path.exists(os.path.join(OUT_DIR, "model.mtl")):
    FILES["model.mtl"] = os.path.getsize(os.path.join(OUT_DIR, "model.mtl"))

blend = os.path.join(OUT_DIR, "model.blend")
bpy.ops.wm.save_as_mainfile(filepath=blend, compress=True)
FILES["model.blend"] = os.path.getsize(blend)

STATS.update({
    "blender": bpy.app.version_string,
    "files": FILES,
    "seconds": TIMES,
    "totalSeconds": round(time.time() - T0, 2),
    "renderSamples": scene.cycles.samples,
})
with open(os.path.join(OUT_DIR, "stats.json"), "w", encoding="utf-8") as fh:
    json.dump(STATS, fh, ensure_ascii=False, indent=1)
log(f"готово за {STATS['totalSeconds']} с: объектов {STATS['objects']}, вершин {STATS['vertices']}, рёбер фасада {STATS['ribs']}")
