# Vision references, ref description and recreation

## How the engine reads every reference

The text encoder (Qwen3-VL-8B) and the vision projector (`mmproj-f16.gguf`) are the same
model family. For every reference attached to an edit, the engine runs the reference
through the vision projector and splices the resulting vision tokens **into the prompt
sequence** as `<image1>`…`<imageN>` blocks, followed by your written prompt. The model
parses image blocks and text as one interleaved sequence.

Consequence: your prompt text *routes* the vision. Naming each ref's role and content
steers exactly what transfers; a vague "use the reference" lets the model take whatever
it wants.

The panel wires this automatically — every `-r` reference loads the vision projector
(`--llm_vision`), and an edit cannot run without it. **Pass every attached reference to
the tool even when your own model cannot view images: the engine sees each ref through
the vision projector regardless. Never drop a ref because you are blind to it.**

## Describe every ref you were given

- Before writing the prompt, look at **each user-attached reference** (`egl_inspect`)
  when your model can view images, and add one factual line per ref stating what it
  actually contains: subject, palette, material, style, exact visible text.
- Describe **non-identity** content concretely — that is how you steer what transfers
  ("`<image2>` supplies the warm brass palette and ribbed texture only").
- **Identity: point, never re-describe.** Write "preserve the identity from `<image1>`",
  not a paragraph of face/body attributes — re-description makes the model regenerate
  a face to match your words instead of preserving the real one.
- If your model cannot view images, do not invent contents. Use the user's own
  description, or state the role only. The engine still reads the actual pixels.

## Prompt structure for reference edits

1. **Operation first** — lead with the requested change.
2. **Canvas** — `<image1>` is the canvas whose framing survives; output inherits its
   aspect unless stated otherwise.
3. **One job per ref** — `<image2>`+ each get a single role; never "the reference image".
4. **What transfers / what must not** — bound every donor: "from `<imageN>` take X
   only; do not transfer its subjects, background or composition."
5. **One blanket preservation clause** — "Keep all untargeted content unchanged."
   Do not re-describe preserved content.
6. **Exact text** — quote every required string verbatim.
7. Tag order must match call order; never reorder inputs to match a prompt.

## Recreate this exact image (`recreate` method)

Route: `egl_edit` with the single user-supplied image as the only input — no donors,
one ref, one job.

1. **Inspect first.** Look at the source; the prompt must describe the full target
   state — composition, subject, palette, lighting, materials, exact text — the way
   official long-form edit prompts do. On this model there is no strength slider:
   fidelity is driven by the prompt, not a denoise value.
2. **Fresh seed, always.** Never reuse the seed that produced the reference — it
   replays the starting noise and returns an oversaturated copy instead of a
   faithful render (verified engine behavior; seed rule in
   `references/engine/qwen-image-2.1-legacy-facts.md`).
3. **One ref only.** Multiple refs degrade identity — recreation uses the single
   source image, nothing else.
4. **State honest limits.** References are downscaled (768 px long side) before
   encoding, so sub-pixel logo/type detail will not survive. Verify with
   `egl_inspect` against the source and report the weakest aspects; never promise
   pixel-perfect output.
5. **Rights.** Do not recreate a real person's likeness or protected work without
   the consent the source requires (extends `reference-mapping.md`).
