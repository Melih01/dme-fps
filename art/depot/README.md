# Depot art and model inventory

[Interactive comparison](compare.html) · [Concept](yard.png) · [Previous scene](before.png) · [Current scene](after.png) · [Godot Forward+](godot.png) · [Offline match](gameplay.png) · [Soldiers in Godot](soldiers.jpg)

The wide comparison uses the same 1320 × 660 WebGL camera for the previous revision (b79d939) and this one. Both use quality 2, a 53° vertical FOV, eye (-1.9, 1.55, -13.45) and target (0, 1.33, 0). The Godot capture uses the same camera in an isolated 4.5 Forward+ scene with the project rendering settings. The separate match capture includes the normal first-person camera, postprocessing, HUD and weapon. The three detail comparisons use 6e89314 as the baseline, matching camera positions and a 2:1 aspect ratio; they predate the newer ground, lighting and Tripo weapons. The concept is art direction. The two renders keep the original solid barriers, ramps, spawn positions and sightlines.

## Source assets

The [second angle](lane.png) looks from (-1.1, 1.55, -14.9) toward (0, 1.3, 0) with the same lens. It shows the barrier and the stacked crates in the foreground on opposite sides of the lane.

Each isolated reference was generated with ImageGen and submitted separately to Tripo Studio HD v2.5 with textures, PBR and a 20,000 triangle target. The panorama and asphalt detail texture were generated separately. Wetness, paint, atmosphere and lighting are applied at runtime. The Tripo asphalt slabs cover repaired loading bays while the continuous road uses a tiled surface shader.

| Reference | Tripo model ID | Triangles | Instances |
| --- | --- | ---: | ---: |
| [crate](crate.png) | 01a285dd-a297-77c8-942f-19e395c8280b | 2788 | 25 |
| [barrier](barrier.png) | 01a285dd-6386-7ce0-a097-2d3169a3efee | 3596 | 12 |
| [container](container.png) | 01a285e7-2bd6-7d32-ad6f-0dd51538362a | 7984 | 28 |
| [crane](crane.png) | 01a285e7-1911-71f2-a8ea-348c29e22496 | 5534 | 8 |
| [wall](wall.png) | 01a285e9-8f68-7f10-8b87-a759255dfd72 | 1276 | 32 |
| [column](column.png) | 01a285e8-e73a-795e-8d36-06bafc84ed65 | 2594 | 4 |
| [rail](rail.png) | 01a285eb-0fde-7518-8419-6e7a77479614 | 3294 | 16 |
| [lamp](lamp.png) | 01a285eb-31df-712d-becf-92cffad87794 | 3090 | 14 |
| [deck](deck.png) | 01a285ec-b923-7a23-a2a6-af213fdd4987 | 3198 | 1 |
| [ramp](ramp.png) | 01a285ec-8fde-714f-8714-b17b3f6b7b79 | 3194 | 2 |
| [ground](ground.png) | 01a285ee-0fef-7ecb-b703-ef1d7953b692 | 798 | 8 |

## First-person weapons

[Blender studio](VX-Studio.blend) · [Studio render](vx-studio-0001.png) · [Web rifle](vx-rifle.jpg) · [Web pistol](vx-pistol.jpg) · [Godot sight](vx-aim.jpg)

### Adobe Substance materials

The models embed the finished atlases. The original Adobe Substance 3D Assets downloads and intermediate renders stay outside the repository. Use the licensed SBSAR versions of the following materials for a fresh build.

| Material | Use |
| --- | --- |
| [Anodized Aluminium](https://substance3d.adobe.com/assets/allassets/a878d7e944f5b9d05eb63c55860df1de3d7afce5) | Rifle receiver and sight housing |
| [Aluminium Scratched](https://substance3d.adobe.com/assets/allassets/e6acc413fbc51cb7dd9b9a924fc121ccd1dfb785) | Scuffs and exposed bevels |
| [Sandblasted Steel](https://substance3d.adobe.com/assets/allassets/17b116512a082276b6b7a828f092fa040eef07d1) | Pistol slide and metal hardware |
| [Used Scratched Rubber](https://substance3d.adobe.com/assets/allassets/1a00d87804ac5fb97a3dea7d72f9d5bdc7a6b188) | Grips, pad and surface wear |
| [Plastic Grip](https://substance3d.adobe.com/assets/allassets/7315569e4774edd2b31ffe80726226d31ee76bf7) | Stippled panels |
| [Base Plastic](https://substance3d.adobe.com/assets/allassets/02c257c0b7fe7c962304dc97aa8bbf31f76d5e1d) | Pistol frame, magazine and rifle stock |

Run these PowerShell commands at the repository root after any legacy builds. The first uses Designer's sbsrender and reads the six files from Downloads by default. Pass -Source to select another directory.

```powershell
./art/depot/render_substance.ps1
blender --background --factory-startup --python art/depot/finish_weapons.py -- "$env:TEMP/SkirmishMaterials"
```

The weapon builder uses model_rifle.py and the sidearm geometry in finish_weapons.py. It writes both clients' rifle (36,809 triangles) and pistol (9,016 triangles). The Substance tiles are the finish only. finish_weapons.py unwraps each gun so that every face has its own texels and bakes the tiles onto that layout in Cycles together with what a repeating tile cannot hold: occlusion, rounded edges, finish worn through on outer edges, dust in recesses, moulded grain and a sheen that varies along the gun. Each GLB contains one paint, one occlusion/roughness/metallic and one tangent normal map, each 2048 × 2048. Both clients read occlusion from the red channel. Keep body, magazine and slide names intact. The new gloves are authored directly in gun space. The studio file contains the imported assets with a separate camera and lighting rig for inspection.

## Glove and reload animation

[WebGL video](reload.mp4) · [Editable scenes](VX-Reload.blend) · [Offline rifle reload](reload-rifle.jpg) · [Offline pistol reload](reload-pistol.jpg)

Run `blender --background --factory-startup --python art/depot/build_gloves.py` after the weapon build. This replaces the legacy arms in both clients and writes models/reload.json. Medium quality and above use two meshes per active weapon (18,752 triangles), with a shared 1024 × 512 textile atlas and shape keys. Low quality keeps its original lightweight view.

The Blender file contains separate VX 1 rifle and VX 2 pistol scenes at 60 fps with a twelve-frame lead-in. Select a scene and play its timeline. The video shows both animations in a fixed WebGL camera test with an empty magazine. The match screenshots show partial reloads.

Each reload.json row stores local gun translation and YXZ Euler rotation, magazine translation and rotation around its rest pivot, support-hand clearance, Carry, Open, Index and slide lock weights. Positions are metres and rotations are radians in client axes. The renderers sample these curves from simulation progress (126 and 84 ticks). Empty reloads move the pistol slide. The magazine and left hand travel out of frame together, reusing the same mesh for the incoming magazine.

## Earlier Tripo weapons, soldier and ship

The original assets were generated directly from text prompts with the Tripo Studio MCP (HD v3.5, 2K textures, PBR). Download each model as GLB, decode it with `gltf-transform dequantize` into one folder under the source name below, then run the Blender scripts. They only scale, pose, split, reduce and export the Tripo meshes.

| Output | Source name | Tripo model ID | Triangles | Script |
| --- | --- | --- | ---: | --- |
| rifle | rifle_hd | 01a28637-65e2-77ea-ae7c-db0e15fff315 | 47793 | build_weapons.py |
| pistol | pistol_hd | 01a28637-39e6-757e-aa6d-af886c7d0ec0 | 29085 | build_weapons.py |
| arms | arm2 | 01a28622-430f-73b4-a80b-780e773992f1 | 19158 | build_weapons.py |
| soldier | soldier_rig | 01a2861e-0110-7027-8bda-f717d822c370 (rigged from 01a2861a-a473-7553-83fb-8d6cca71e625) | 26152 | build_soldier.py |
| ship | ship | 01a2861e-c101-77fa-87a8-1ea5ce3ef809 | 19060 | build_ship.py |

The two original guns were generated with detailed geometry, a 1.5 million triangle limit, 4K textures and delighting, and exported with 4K maps. An earlier pair made with a 30,000 triangle limit had melted details and baked highlights. build_weapons.py reduces each source to a game mesh, unwraps it into box-projected islands and bakes base color, roughness/metallic and a tangent-space normal map from the source in Cycles. [Before and after](weapons-before-after.jpg) · [In game](weapon-view.jpg)

`blender --background --python art/depot/build_weapons.py -- <folder>`, and the same for the other two. Run build_weapons first: the soldier carries the exported rifle. Both clients animate the soldier's legs from its bones and color the arm bands per player. Without the models (low quality or a failed download) the box-built weapons and avatars remain.

## First-person rifle revision

[WebGL close-ups before (left) and after (right)](stock-check.png) · [WebGL reload](rifle-reload-web.jpg) · [Godot reload](rifle-reload-godot.png)

The current first-person rifle supersedes the original Tripo rifle in the table. The stock, cheek pad and magazine are built in `model_rifle.py`. Its 35,909 body triangles and 3,412 magazine triangles share one material with three 2048² maps. The stock uses a separate rubber finish in the source atlas. The magazine receives extra UV area and local occlusion so its shading moves with the hand.

Run `art/depot/render_substance.ps1` with the six licensed source materials available locally. Then run `blender --background --factory-startup --python-exit-code 1 --python art/depot/finish_weapons.py -- <render-folder> rifle` from the repository root. This writes both clients' rifle files. Omitting the final weapon name rebuilds both weapons. Running the older Tripo build afterwards overwrites the first-person models.

## Runtime assets

Export GLB with 512 px textures for the crane, lamp, rail and column and 1024 px for the others. Use glTF Transform 4.5.1 to decode meshopt, dequantize and simplify. Bake orientation and center into the vertices, normalizing each axis to [-0.5, 0.5] and transforming normals by the inverse transpose. Keep a single mesh with identity transform, Y up, long horizontal edge along X. Embed base color, metallic-roughness and normal maps.

Keep identical GLBs and JPEGs under web/models and godot/models so each client can ship independently. Godot embeds textures during import. The web loader and its two utilities come from Three.js r187 under the license in web/vendor/three. Both clients consume the render-only props in level.json. Regenerate the layout with python crates/skirmish/level/make_level.py. A box index identifies a replaced visual. A value of -1 adds decoration. Keep the original boxes for impact tests. Low quality skips all GLBs.

Before the weapons, soldier and ship were added, at medium quality 11 instanced groups have 150 placements and 543,818 triangles before culling. The 11 GLBs and two JPEGs total 7.38 MB. High and ultra include six face textures and three hardware meshes for a total of 9.79 MB per client, 199 placements and 596,266 triangles. With the five newer models every file under web/models totals 25.37 MB. These figures exclude procedural geometry and HTTP compression. Rendering cost depends on device, resolution, shadows and postprocessing.

## Blender hardware

Run `blender --background --python art/depot/build_fittings.py` from the repository root with Blender 5.1 to regenerate both copies. These additions use vertex colors and a single metal material per mesh. They reuse the transforms of the Tripo props that replace boxes, skipping the distant containers. They receive shadows and have no collision shapes.

| Mesh | Triangles per instance | Instances |
| --- | ---: | ---: |
| Crate corner plates and bolts | 992 | 25 |
| Container posts, castings and door locks | 1,792 | 12 |
| Barrier reflector housings and lenses | 512 | 12 |

## Surface detail

The six *-face.jpg files are JPEG encodings of the original isolated references. The face quads in make_level.py describe the corners in source pixels, from left to right on each row. Both renderers sample these regions in object space and fade to the Tripo texture at bevels. Normal and roughness maps remain active. The container, barrier and ramp have been adjusted inside their unit bounds to flatten warped edges and keep contact with the deck or pavement.

The web client reflects the scene in the wet road at high and ultra quality. The 640 × 360 reflection target updates at most 30 times per second and is reprojected using the capture camera between updates. Lower quality settings retain the static environment probe. Godot Forward+ uses screen-space reflections and volumetric fog.
