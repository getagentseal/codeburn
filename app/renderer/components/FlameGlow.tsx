import { useEffect, useRef, useState } from 'react'

import { FlameMark } from './FlameMark'
import { POLY, SDF_B64 } from './flameData'
import { motionClass } from '../lib/motion'

// Shader, constants and colours from the codeburn.app hero flame (FlameGlow.tsx), idle state.
const VS = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`

const FS = `
precision highp float;

uniform vec2      uRes;
uniform sampler2D uSDF;      // r = outer silhouette, g = inner flame
uniform float     uTime;
uniform vec2      uOrigin;
uniform float     uS;
uniform float     uSrc;
uniform float     uCOut;
uniform float     uCIn;

uniform vec2  uLamp;
uniform float uReach;
uniform float uAmbient;
uniform float uSigma;        // outer halo thickness
uniform float uSigmaIn;      // inner flame's rim, much tighter
uniform float uGain;
uniform float uHover;        // 0 idle, 1 hovered: the outer halo only shows on hover
uniform vec3  uEmber;
uniform vec3  uMid;
uniform vec3  uCore;
uniform float uNoise;
uniform float uSeed;

const float DOTS = 46.0;       // dots across the field

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7)) + uSeed) * 43758.5453);
}

float lattice(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(lattice(i), lattice(i + vec2(1.0, 0.0)), f.x),
             mix(lattice(i + vec2(0.0, 1.0)), lattice(i + 1.0), f.x), f.y);
}

float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) {
    v += a * noise(p);
    p = mat2(1.6, 1.2, -1.2, 1.6) * p;
    a *= 0.5;
  }
  return v;
}

// slow fire rising through the flame; it sets how big and hot each dot is
float fire(vec2 u) {
  vec2 p = vec2(u.x * 4.2, u.y * 3.0 + uTime * 0.55);
  vec2 w = vec2(fbm(p + vec2(0.0, uTime * 0.2)), fbm(p + vec2(5.2, 1.3)));
  return fbm(p + 2.1 * w + vec2(0.0, uTime * 0.35));
}

vec3 ember(float t) {
  vec3 c = mix(vec3(0.0), vec3(0.34, 0.035, 0.01), smoothstep(0.0, 0.28, t));
  c = mix(c, vec3(0.95, 0.26, 0.04), smoothstep(0.22, 0.55, t));
  c = mix(c, vec3(1.0, 0.6, 0.14), smoothstep(0.5, 0.78, t));
  return mix(c, vec3(1.0, 0.92, 0.66), smoothstep(0.76, 1.0, t));
}

vec3 shade(float v) {
  float t = clamp(v, 0.0, 1.0);
  vec3 col = mix(uEmber, uMid,  smoothstep(0.0, 0.45, t));
  col      = mix(col,    uCore, smoothstep(0.55, 1.0, t));
  return col * t;
}

void main() {
  vec2 p  = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 uv = (p - uOrigin) / uS;
  vec2 q  = clamp(uv, 0.0, 1.0);
  vec2 tx = texture2D(uSDF, q).rg;

  float outside = distance(uv, q) * uSrc;      // keep growing past the tile
  float scale   = uS / uSrc;

  float xo = 2.0 * tx.r - 1.0;
  float xi = 2.0 * tx.g - 1.0;

  float dO = (sign(xo) * uCOut * xo * xo + outside) * scale;   // outer, screen px
  float dI = (sign(xi) * uCIn  * xi * xi + outside) * scale;   // inner, screen px

  // outside the big flame: the halo we fitted to the video.
  // inside it: a tight rim around the smaller flame, so the big one still
  // reads as solid black and the small one sits inside it, lit.
  float haloOuter = uHover * uSigma / (uSigma + max(dO, 0.0));
  float rimInner  = exp(-max(dI, 0.0) / uSigmaIn);

  float isOutside = smoothstep(-1.0, 1.0, dO);
  float glow = mix(rimInner, haloOuter, isOutside);
  glow *= smoothstep(-1.0, 1.0, dI);           // the inner flame is solid too

  float dc   = distance(p, uLamp) / uReach;
  float lamp = pow(1.0 / (1.0 + dc * dc), 1.3);
  float grain = mix(1.0, 0.45 + 0.55 * hash(floor(p)), uNoise);

  vec3 col = shade(uGain * glow * max(lamp, uAmbient) * grain);

  // ember dots fill the space between the flames, clear of the inner rim
  if (dO < 1.0 && dI > 0.0) {
    vec2 g = uv * DOTS;
    float stagger = 0.5 * mod(floor(g.y), 2.0);
    g.x += stagger;
    vec2 cell = floor(g) + 0.5;
    float f = 0.8 * smoothstep(0.28, 0.78, fire((cell - vec2(stagger, 0.0)) / DOTS)) + 0.35 * lamp;
    float radius = mix(0.1, 0.47, clamp(f, 0.0, 1.0));
    float disc = 1.0 - smoothstep(-0.5, 0.5, (length(g - cell) - radius) * uS / DOTS);
    disc *= (1.0 - isOutside) * smoothstep(0.35, 1.0, dI / uSigmaIn);
    col = max(col, ember(0.3 + 0.65 * f) * disc);
  }

  float dth = (hash(p + 7.77) - 0.5) / 255.0;
#ifdef LIGHT
  // The flame itself is black, and the ground shows around it and through the inner one.
  float body = (1.0 - isOutside) * smoothstep(-1.0, 1.0, dI);
  gl_FragColor = vec4(min(col * body, body), body);
#else
  vec3 c = clamp(col + dth, 0.0, 1.0);
  gl_FragColor = vec4(c, max(max(c.r, c.g), c.b));
#endif
}
`

const BBOX_REF = 0.8214
const SIGMA = 0.27
const SIGMA_IN = 0.05
const IDLE_REACH = 0.5
const IDLE_GAIN = 0.72
const AMBIENT = 0.14
const SWEEP_PERIOD = 9000

const EMBER = [1.0, 0.32, 0.1]
const MID = [1.0, 0.55, 0.15]
const CORE = [1.0, 0.9, 0.55]

const NOISE = 0.42
const EASE = 0.14
const FRAME_MS = 1000 / 60
// It burns while the history is read, so it draws no more often than it has to.
const DRAW_MS = 1000 / 30

const DOTS_ACROSS = 46
// Below about 3 device px per dot the ember grid turns to mush, so the still mark stands in.
const MIN_DOT_PX = 3

const SRC = 1254
const C_OUT = 620
const C_IN = 320

function link(gl: WebGLRenderingContext, ground: 'dark' | 'light'): WebGLProgram | null {
  const compile = (t: number, src: string) => {
    const sh = gl.createShader(t)!
    gl.shaderSource(sh, src)
    gl.compileShader(sh)
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? '')
    return sh
  }
  try {
    const prog = gl.createProgram()!
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS))
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, ground === 'light' ? `#define LIGHT\n${FS}` : FS))
    gl.linkProgram(prog)
    return prog
  } catch {
    return null
  }
}

function dotPx(size: number): number {
  return (size * Math.min(devicePixelRatio || 1, 2)) / DOTS_ACROSS
}

// The site's flame as it sits untouched: ember dots on rising noise, the lit inner rim and a
// light sweeping the outline. On a dark ground it is transparent where the site paints black.
// Too small for its dots, or without WebGL, it shows the still mark with the light pulsing
// instead.
export function FlameGlow({ size, className = '', ground = 'dark' }: { size: number; className?: string; ground?: 'dark' | 'light' }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [still, setStill] = useState(() => dotPx(size) < MIN_DOT_PX)

  useEffect(() => {
    const canvas = canvasRef.current
    if (still || !canvas) return
    const gl = canvas.getContext('webgl', { antialias: false, alpha: true, premultipliedAlpha: true })
    if (!gl) {
      setStill(true)
      return
    }
    const onLost = () => setStill(true)
    canvas.addEventListener('webglcontextlost', onLost)
    const release = () => {
      canvas.removeEventListener('webglcontextlost', onLost)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
    const prog = link(gl, ground)
    if (!prog) {
      release()
      setStill(true)
      return
    }
    gl.useProgram(prog)

    const b = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, b)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    const aPos = gl.getAttribLocation(prog, 'aPos')
    gl.enableVertexAttribArray(aPos)
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)

    const U = (n: string) => gl.getUniformLocation(prog, n)

    const seg: number[][] = []
    const cum = [0]
    for (let i = 0; i < POLY.length; i += 2) {
      const j = (i + 2) % POLY.length
      seg.push([POLY[i], POLY[i + 1], POLY[j], POLY[j + 1]])
      cum.push(cum[cum.length - 1] + Math.hypot(POLY[j] - POLY[i], POLY[j + 1] - POLY[i + 1]))
    }
    const TOTAL = cum[cum.length - 1]
    function onOutline(t: number) {
      let target = (t % 1) * TOTAL, lo = 0, hi = seg.length - 1
      while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m + 1] < target) lo = m + 1; else hi = m }
      const s0 = seg[lo], k = (target - cum[lo]) / Math.max(cum[lo + 1] - cum[lo], 1e-9)
      return [s0[0] + (s0[2] - s0[0]) * k, s0[1] + (s0[3] - s0[1]) * k]
    }

    const dpr = Math.min(devicePixelRatio || 1, 2)
    const px = Math.round(size * dpr)
    canvas.width = px
    canvas.height = px
    gl.viewport(0, 0, px, px)
    const shapeRef = px * BBOX_REF

    let lx = px / 2, ly = px / 2
    let raf = 0
    let disposed = false

    const img = new Image()
    img.onload = () => {
      if (disposed) return
      const tex = gl.createTexture()
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.uniform1i(U('uSDF'), 0)

      const reduce = matchMedia('(prefers-reduced-motion: reduce)')

      gl.uniform1f(U('uSrc'), SRC)
      gl.uniform1f(U('uCOut'), C_OUT)
      gl.uniform1f(U('uCIn'), C_IN)
      gl.uniform1f(U('uNoise'), NOISE)
      gl.uniform1f(U('uSeed'), Math.random() * 100)
      gl.uniform1f(U('uAmbient'), AMBIENT)
      gl.uniform3f(U('uEmber'), EMBER[0], EMBER[1], EMBER[2])
      gl.uniform3f(U('uMid'), MID[0], MID[1], MID[2])
      gl.uniform3f(U('uCore'), CORE[0], CORE[1], CORE[2])
      gl.uniform2f(U('uRes'), px, px)
      gl.uniform2f(U('uOrigin'), 0, 0)
      gl.uniform1f(U('uS'), px)
      gl.uniform1f(U('uSigma'), shapeRef * SIGMA)
      gl.uniform1f(U('uSigmaIn'), shapeRef * SIGMA_IN)
      gl.uniform1f(U('uReach'), shapeRef * IDLE_REACH)
      gl.uniform1f(U('uHover'), 0)
      gl.uniform1f(U('uGain'), IDLE_GAIN)
      const uTime = U('uTime')
      const uLamp = U('uLamp')

      const t0 = performance.now()
      let drawn = -Infinity
      ;(function frame(now: number) {
        if (disposed) return
        raf = requestAnimationFrame(frame)
        // Half a frame of slack: the next one can come a little early.
        if (now - drawn < DRAW_MS - FRAME_MS / 2) return
        const ease = 1 - (1 - EASE) ** Math.min((now - drawn) / FRAME_MS, 60)
        drawn = now
        const elapsed = reduce.matches ? 0 : now - t0
        const n = onOutline((elapsed % SWEEP_PERIOD) / SWEEP_PERIOD)
        lx += (n[0] * px - lx) * ease
        ly += (n[1] * px - ly) * ease
        gl.uniform1f(uTime, 12 + (elapsed / 1000) % 3600) // wrapped: float precision fades on long-open windows
        gl.uniform2f(uLamp, lx, ly)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
      })(t0)
    }
    img.src = 'data:image/png;base64,' + SDF_B64

    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      release()
    }
  }, [size, still, ground])

  if (still) {
    return (
      <div className={className} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: size, height: size }} aria-hidden="true">
        <span className={motionClass('flame-still', 'flame-still-pulse')}>
          <FlameMark size={Math.round(size * BBOX_REF)} />
        </span>
      </div>
    )
  }
  // A context that was let go never comes back, so another ground or size gets a canvas of its own.
  return <canvas key={`${ground} ${size}`} ref={canvasRef} className={className} style={{ display: 'block', width: size, height: size }} aria-hidden="true" />
}
