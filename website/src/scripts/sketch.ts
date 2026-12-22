/**
 * Draw each `.sketch` when it scrolls into view: pencil first, then watercolor.
 *
 * The finished picture is an ordinary `<img>` in the page. The drawing is a canvas on top of it that exists only while
 * the hand is at work. A visitor without script, without WebGL 2, or with reduced motion sees the finished picture.
 */
const PENCIL_MS = 900;
const WASH_DELAY_MS = 750;
const WASH_MS = 650;
const DRAWING_MS = WASH_DELAY_MS + WASH_MS;

/** The share of a picture that must be in view before its drawing starts. */
const ENTERED = 0.25;
/** The sticky header covers this much of the top of the window: `--nav-height` in global.css. */
const HEADER_PX = 60;

const VERTEX = `#version 300 es
out vec2 uv;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  uv = vec2(corner.x, 1.0 - corner.y);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D art, plan;
uniform float pencil, wash;
in vec2 uv;
out vec4 color;
const vec3 LUMA = vec3(0.3, 0.59, 0.11);
void main() {
  vec3 paint = texture(art, uv).rgb;
  float drawnAt = texture(plan, vec2(uv.x, uv.y * 0.5)).r;
  float wetAt = texture(plan, vec2(uv.x, 0.5 + uv.y * 0.5)).r;

  // A pencil line is what is darker than the paint around it. The darkest of the near samples makes the stroke wider
  // than the painted line, so that it still reads on a small screen.
  float around = dot(textureLod(art, uv, 3.5).rgb, LUMA);
  vec2 near = vec2(1.2) / vec2(textureSize(art, 0));
  float darkest = dot(paint, LUMA);
  for (int i = 0; i < 4; i++) {
    vec2 side = vec2(i < 2 ? near.x : 0.0, i < 2 ? 0.0 : near.y) * (i % 2 == 0 ? 1.0 : -1.0);
    darkest = min(darkest, dot(texture(art, uv + side).rgb, LUMA));
  }
  float line = clamp((1.0 - darkest / max(around, 0.02) - 0.05) * 4.8, 0.0, 0.88);
  vec3 sketch = mix(vec3(1.0), vec3(0.27, 0.28, 0.33), line * smoothstep(drawnAt, drawnAt + 0.015, pencil));

  // Pigment gathers at the edge of a wet wash, so the front of the paint is a little darker.
  float wet = smoothstep(wetAt, wetAt + 0.2, wash);
  float rim = smoothstep(wetAt, wetAt + 0.03, wash) * (1.0 - smoothstep(wetAt + 0.03, wetAt + 0.14, wash));
  color = vec4(mix(sketch, paint, wet) * mix(vec3(1.0), mix(vec3(0.93), paint, 0.25), rim * 0.45), 1.0);
}`;

const loadBitmap = async (url: string) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return createImageBitmap(await response.blob());
};

const prepare = async (sketch: HTMLElement) => {
  const image = sketch.querySelector("img");
  const plan = sketch.dataset["plan"];
  if (image === null || plan === undefined) throw new Error("A sketch needs a picture and a plan");
  image.loading = "eager";
  const [art, order] = await Promise.all([image.decode().then(() => createImageBitmap(image)), loadBitmap(plan)]);
  return { art, order };
};

type Materials = Awaited<ReturnType<typeof prepare>>;

const draw = ({ art, order }: Materials, sketch: HTMLElement) =>
  new Promise<void>((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = art.width;
    canvas.height = art.height;
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false });
    if (gl === null) return reject(new Error("WebGL 2 is not available"));

    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(type);
      if (shader === null) return reject(new Error("The WebGL context was lost"));
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return reject(new Error("The sketch shader did not link"));
    gl.useProgram(program);

    for (const [unit, name, bitmap] of [[0, "art", art], [1, "plan", order]] as const) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, name === "art" ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      if (name === "art") gl.generateMipmap(gl.TEXTURE_2D);
      gl.uniform1i(gl.getUniformLocation(program, name), unit);
      bitmap.close();
    }

    const pencil = gl.getUniformLocation(program, "pencil");
    const wash = gl.getUniformLocation(program, "wash");
    // Both maps run from 0 to 1. The extra distance lets the last soft edge finish.
    const progress = (elapsed: number, duration: number) => Math.max(0, Math.min(1, elapsed / duration)) * 1.25 - 0.02;
    // The clock sets the pace. A visitor who scrolls faster than the clock pulls the drawing along, so that it is
    // finished when the top of the picture reaches the header and starts to leave the window.
    const enteredAt = sketch.getBoundingClientRect();
    const room = Math.max(enteredAt.top - HEADER_PX, enteredAt.height / 2);
    let elapsed = 0;
    let before: number | undefined;
    const frame = (now: number) => {
      elapsed += now - (before ?? now);
      before = now;
      const travelled = (enteredAt.top - sketch.getBoundingClientRect().top) / room;
      elapsed = Math.max(elapsed, travelled * DRAWING_MS);
      gl.uniform1f(pencil, progress(elapsed, PENCIL_MS));
      gl.uniform1f(wash, progress(elapsed - WASH_DELAY_MS, WASH_MS));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (elapsed < DRAWING_MS) return requestAnimationFrame(frame);
      sketch.classList.add("done");
      canvas.remove();
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      resolve();
    };
    sketch.append(canvas);
    requestAnimationFrame(frame);
  });

/** Wait until the element is in view, as the observer options define it. */
const inView = (element: Element, options: IntersectionObserverInit) =>
  new Promise<void>((resolve) => {
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      resolve();
    }, options);
    observer.observe(element);
  });

const run = async (sketch: HTMLElement) => {
  try {
    await inView(sketch, { rootMargin: "100% 0px" });
    const materials = await prepare(sketch);
    await inView(sketch, { threshold: ENTERED });
    await draw(materials, sketch);
  } catch {
    // The finished picture is the fallback for every failure, so the page needs no message.
    sketch.classList.add("done");
  }
};

if (document.documentElement.classList.contains("sketching")) {
  document.documentElement.classList.add("sketch-loaded");
  for (const sketch of document.querySelectorAll<HTMLElement>(".sketch")) void run(sketch);
}
