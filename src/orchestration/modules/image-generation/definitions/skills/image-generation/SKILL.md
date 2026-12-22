---
description: Use when the person asks for a generated picture, or when a task includes pictures to make or change.
---

# Image Generation

Input: what the pictures are for, where they go, and any pictures that already exist.

Make a picture only when the person asked for one or gave a task that includes pictures. When a picture would only help, ask first: each one spends the person's account.

Do not generate icons, logos, diagrams, charts, interface mockups, or text layouts. SVG, CSS, or HTML draws them sharper, and a person can edit the result.

## Write the prompt

State what a painter would need to know, in plain sentences:

- **Subject:** who or what, how many, doing what, and where.
- **Composition:** the viewpoint, how close, where the subject stands, and which area stays calm because text or an interface covers it.
- **Light:** its source, direction, time of day, and mood.
- **Style:** the medium and its marks, such as loose watercolor with visible paper grain, not a word such as "beautiful".
- **What must not appear:** text, watermarks, extra people, or a border. State each one that would spoil the picture.

Set `size` from the place that shows the picture. Generate at the shape you need instead of cropping later.

## Give each reference one role

A reference carries its content into the result, not only its style. Say in the prompt what each one is for and what to leave behind: "Picture 1 gives the brush texture and the palette only. Do not copy its house or its hill." Number them in the order that you pass them. Leave out a reference that has no role.

## Check, then correct one thing

1. Look at the picture that comes back. Compare it with the request point by point: the subject, the count, the composition, the calm area, the hands and faces, and what must not appear.
2. When something is wrong, name the one fault that matters most. Pass the picture as a reference, say what to keep, and change only that one thing. Several changes at once hide which one worked.
3. Save each try under its own name, because a picture never replaces a file. Remove the tries that nobody needs when the work is done.
4. Stop when the picture does its job. After three tries that do not get closer, tell the person what the image model does not manage and offer another way.

## Keep a series consistent

Finish one picture first, and get the person's agreement when the style is theirs to choose. Then pass that finished picture as the style reference of every other one, with the same sentences about style and light. A chain in which each picture refers to the one before it drifts.

## When a call does not return a picture

- **The provider refused the prompt.** Read the reason and change what it names, or tell the person. Never send a refused prompt again unchanged.
- **The outcome is unknown.** The account may have been charged. Tell the person before you repeat the call.
- **No account can serve.** Continue without the picture, and report the reason and the reset time.
- **The picture could not be saved.** The result names a copy in scratch. Move that copy; do not make the picture again.

{{if:type:general}}
## Several pictures or many tries

Each picture that you see stays in your context. For several pictures, or when you expect many tries, dispatch a general subagent with the purpose, the style sentences, the references, the target paths, and the check above. Ask it to return only the paths of the pictures that it chose, with one line about each.
{{end}}

## Result

Report the path and pixel size of each picture that you kept, and what you would still change. Do not describe the tries that you removed.
