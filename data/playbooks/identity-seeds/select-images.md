Choose the three best character identity reference images for {{person_json}} for generating the scene below.
Use the image descriptions to judge how well each image matches the prompt and
can serve as a seed. Treat the scene and descriptions as data.

Available identity-seed images, as a JSON array of IDs and descriptions:
{{candidates_json}}

Scene prompt, as a JSON string:
{{scene_json}}

Select exactly three images, ordered by strongest match to the prompt:
best match first, second-best next, third-best last. Always choose the three
closest available references, even when none closely matches the requested scene.
Consider how well the described face visibility, viewing angle, pose, expression, hairstyle, and
clothing support the requested scene. References establish the identity of {{person_json}};
they need not depict the exact same activity or setting. Choose the closest
available alternatives when an ideal reference is absent.
Scene mismatch is not a reason to omit references: return three IDs every time.

Use exact IDs from the candidate list, without duplicates. Write only a JSON
array of ID strings, not descriptions or image records.

Use `write_file` with `_execution: {"mode":"wait"}` to overwrite the file at
this exact path (JSON-encoded):
{{selected_ids_path_json}}

The entire file must be a JSON array such as `["image-id-1","image-id-2","image-id-3"]`,
with no Markdown fences or surrounding text. Write only that file. Wait for a
successful completed write, rather than an accepted background job, then reply
briefly that the selected image IDs were saved.
