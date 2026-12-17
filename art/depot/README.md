# Depot art and model inventory

[Interactive comparison](compare.html) · [Concept](yard.png) · [Previous scene](before.png) · [Current scene](after.png) · [Godot Forward+](godot.png) · [Offline match](gameplay.png)

The wide comparison uses the same 1320 × 660 WebGL camera for the previous revision (b79d939) and this one. Both use quality 2, a 53° vertical FOV, eye (-1.9, 1.55, -13.45) and target (0, 1.33, 0). The Godot capture uses the same camera in an isolated 4.5 Forward+ scene with the project rendering settings. The separate match capture includes the normal first-person camera, postprocessing, HUD and weapon. The three detail comparisons use 6e89314 as the baseline, matching camera positions and a 2:1 aspect ratio. The concept is art direction. The two renders keep the original solid barriers, ramps, spawn positions and sightlines.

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

## Runtime assets

Export GLB with 512 px textures for the crane, lamp, rail and column and 1024 px for the others. Use glTF Transform 4.5.1 to decode meshopt, dequantize and simplify. Bake orientation and center into the vertices, normalizing each axis to [-0.5, 0.5] and transforming normals by the inverse transpose. Keep a single mesh with identity transform, Y up, long horizontal edge along X. Embed base color, metallic-roughness and normal maps.

Keep identical GLBs and JPEGs under web/models and godot/models so each client can ship independently. Godot embeds textures during import. The web loader and its two utilities come from Three.js r187 under the license in web/vendor/three. Both clients consume the render-only props in level.json. Regenerate the layout with python crates/skirmish/level/make_level.py. A box index identifies a replaced visual. A value of -1 adds decoration. Keep the original boxes for impact tests. Low quality skips all GLBs.

At medium quality, 11 instanced groups have 150 placements and 543,818 triangles before culling. The 11 GLBs and two JPEGs total 7.38 MB. High and ultra include six face textures and three hardware meshes for a total of 9.79 MB per client, 199 placements and 596,266 triangles. These figures exclude procedural geometry and HTTP compression. Rendering cost depends on device, resolution, shadows and postprocessing.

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
