# Depot props

[Sunset concept](yard.png) · [Web scene capture](web-preview.png)

The two isolated references were generated with ImageGen and submitted separately to Tripo Studio HD v2.5 with PBR textures. The scene concept shows the intended art direction. Only the crates and barriers were replaced.

| Reference | Tripo model ID | Triangles | Instances |
| --- | --- | ---: | ---: |
| [Timber crate](crate.png) | 01a285dd-a297-77c8-942f-19e395c8280b | 2,788 | 25 |
| [Concrete barrier](barrier.png) | 01a285dd-6386-7ce0-a097-2d3169a3efee | 3,596 | 12 |

## Asset contract

Export GLB with 1024 px textures. Decode meshopt and dequantize before simplifying. These assets used glTF Transform 4.5.1 with a maximum error of 0.005 and target ratios of 0.13 for the crate and 0.18 for the barrier. Bake orientation and center into the vertices, normalizing each axis to [-0.5, 0.5] and transforming normals by the inverse transpose. Keep a single mesh with identity transform, Y up, long edge along X. Embed base color, metallic-roughness and normal maps.

Keep identical GLBs under web/models and godot/models so each client can ship independently. Godot embeds textures during import. The web loader and its two utilities come from Three.js r187 under the license in web/vendor/three. Both clients scale the meshes using level.json, rotate Z-oriented barriers and retain the procedural versions on low quality.
