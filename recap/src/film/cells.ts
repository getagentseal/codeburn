import * as THREE from 'three'

export interface Cell {
  x: number
  z: number
  height: number
  scale: number
  color: THREE.Color
}
/** Where the camera looks (x, y, z), its elevation and azimuth in degrees, its distance and how far the picture is shifted. */
export interface View {
  x: number
  y: number
  z: number
  el: number
  az: number
  d: number
  ox: number
  oy: number
}
export interface Fit {
  el: number
  az: number
  /** Left, top, right and bottom of the picture, 0 to 1. */
  area: number[]
}
type Point = [x: number, y: number]

const MOST = 420
const SKY: THREE.ShaderMaterialParameters = {
  side: THREE.BackSide,
  vertexShader: 'varying vec3 d;void main(){d=normalize(position);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
  fragmentShader: `varying vec3 d;
    void main(){
      vec3 n=normalize(d);
      float s=smoothstep(.80,.97,dot(n,normalize(vec3(-.75,.35,.55))))*5.+smoothstep(.86,.97,dot(n,normalize(vec3(.8,.3,-.5))))*3.;
      gl_FragColor=vec4(vec3(.62+.30*n.y)+s*vec3(1.,.96,.9),1.);
    }`,
}
const CONTACT: THREE.ShaderMaterialParameters = {
  transparent: true,
  depthWrite: false,
  vertexShader: `varying vec2 p;varying float k;
    void main(){
      p=position.xz;
      vec4 w=instanceMatrix*vec4(position,1.);
      k=length(instanceMatrix[0].xyz);
      w.y=.02;
      gl_Position=projectionMatrix*viewMatrix*w;
    }`,
  fragmentShader: `varying vec2 p;varying float k;
    void main(){gl_FragColor=vec4(.12,.05,.02,.16*k*pow(smoothstep(2.1,.5,length(p)),1.6));}`,
}

export const color = (value: string) => new THREE.Color(value)

function hexagon() {
  const RADIUS = 0.8
  const ROUND = 0.17
  const corner = (i: number): Point => [Math.cos(Math.PI / 6 + (i * Math.PI) / 3) * RADIUS, Math.sin(Math.PI / 6 + (i * Math.PI) / 3) * RADIUS]
  const towards = (a: Point, b: Point): Point => [a[0] + (b[0] - a[0]) * ROUND, a[1] + (b[1] - a[1]) * ROUND]
  const shape = new THREE.Shape()
  for (let i = 0; i < 6; i++) {
    const here = corner(i)
    const from = towards(here, corner(i - 1))
    if (i) shape.lineTo(...from)
    else shape.moveTo(...from)
    shape.quadraticCurveTo(...here, ...towards(here, corner(i + 1)))
  }
  shape.closePath()
  // Few corners: without a graphics chip they take most of the time, and more of them look the same at this size.
  const bevel = { bevelEnabled: true, bevelThickness: 0.11, bevelSize: 0.11, bevelSegments: 2 }
  return new THREE.ExtrudeGeometry(shape, { depth: 0.34, curveSegments: 2, ...bevel }).rotateX(-Math.PI / 2).translate(0, 0.11, 0)
}

/** Up to 420 hexagon towers in one draw call. */
export function createCells() {
  const canvas = document.createElement('canvas')
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })
  renderer.toneMapping = THREE.NeutralToneMapping
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFShadowMap
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(26, 1, 1, 900)

  const room = new THREE.Scene()
  room.add(new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), new THREE.ShaderMaterial(SKY)))
  const environment = new THREE.PMREMGenerator(renderer)
  scene.environment = environment.fromScene(room, 0.03).texture
  scene.environmentIntensity = 0.8
  environment.dispose()
  const sun = new THREE.DirectionalLight('#fff2e0', 2.25)
  sun.castShadow = true
  sun.shadow.mapSize.set(4096, 4096)
  sun.shadow.radius = 7
  sun.shadow.bias = -0.0004
  sun.shadow.normalBias = 0.04
  scene.add(sun, sun.target)

  const geometry = hexagon()
  const height = new THREE.InstancedBufferAttribute(new Float32Array(MOST).fill(1), 1)
  geometry.setAttribute('aHeight', height)
  const grow = (shader: { vertexShader: string }) => {
    const raised = '#include <begin_vertex>\n transformed.y += step(.28, position.y) * (aHeight - 1.) * .56;'
    shader.vertexShader = 'attribute float aHeight;\n' + shader.vertexShader.replace('#include <begin_vertex>', raised)
  }
  const material = new THREE.MeshPhysicalMaterial({ roughness: 0.5, clearcoat: 0.22, clearcoatRoughness: 0.2, specularIntensity: 0.3 })
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking })
  material.onBeforeCompile = depth.onBeforeCompile = grow
  const cells = new THREE.InstancedMesh(geometry, material, MOST)
  cells.customDepthMaterial = depth
  cells.castShadow = cells.receiveShadow = true
  cells.frustumCulled = false
  cells.setColorAt(0, color('#fff'))

  const ground = new THREE.PlaneGeometry(1600, 1600).rotateX(-Math.PI / 2).translate(0, 0.01, 0)
  const shade = new THREE.Mesh(ground, new THREE.ShadowMaterial({ color: '#2a1206', opacity: 0.2 }))
  shade.receiveShadow = true
  const spot = new THREE.PlaneGeometry(4.4, 4.4).rotateX(-Math.PI / 2)
  const contact = new THREE.InstancedMesh(spot, new THREE.ShaderMaterial(CONTACT), MOST)
  contact.frustumCulled = false
  scene.add(cells, shade, contact)

  const aim = ({ x, y, z, el, az, d, ox, oy }: View, w: number, h: number) => {
    const [e, a] = [(el * Math.PI) / 180, (az * Math.PI) / 180]
    camera.aspect = w / h
    camera.position.set(x + Math.sin(a) * Math.cos(e) * d, y + Math.sin(e) * d, z + Math.cos(a) * Math.cos(e) * d)
    camera.lookAt(x, y, z)
    camera.setViewOffset(w, h, -ox * w, -oy * h, w, h)
    camera.updateMatrixWorld(true)
  }

  const point = new THREE.Vector3()
  const fit = (list: { x: number; z: number; h: number }[], { el, az, area }: Fit, aspect: number) => {
    const range = (values: number[]) => [Math.min(...values), Math.max(...values)]
    const middle = ([a, b]: number[]) => (a + b) / 2
    const view: View = { x: middle(range(list.map(o => o.x))), y: 0, z: middle(range(list.map(o => o.z))), el, az, d: 60, ox: 0, oy: 0 }
    let across = [0, 1]
    let down = [0, 1]
    for (let i = 0; i < 9; i++) {
      aim(view, aspect, 1)
      const xs: number[] = []
      const ys: number[] = []
      for (const { x, z, h } of list) {
        for (const [dx, y, dz] of [[-1, 0, 0], [1, 0, 0], [0, 0, 1], [0, h * 0.56, -1]]) {
          point.set(x + dx, y, z + dz).project(camera)
          xs.push((point.x + 1) / 2)
          ys.push((1 - point.y) / 2)
        }
      }
      across = range(xs)
      down = range(ys)
      view.d *= Math.max((across[1] - across[0]) / (area[2] - area[0]), (down[1] - down[0]) / (area[3] - area[1]))
    }
    view.d = Math.max(view.d, 34)
    view.ox = (area[0] + area[2]) / 2 - middle(across)
    view.oy = (area[1] + area[3]) / 2 - middle(down)
    return view
  }

  const place = new THREE.Matrix4()
  const shot = (w: number, h: number, view: View, background: THREE.ColorRepresentation, list: Cell[]) => {
    const n = Math.min(MOST, list.length)
    for (let i = 0; i < n; i++) {
      const cell = list[i]
      const scale = Math.max(0.0001, cell.scale)
      place.makeScale(scale, scale, scale).setPosition(cell.x, 0, cell.z)
      cells.setMatrixAt(i, place)
      contact.setMatrixAt(i, place)
      cells.setColorAt(i, cell.color)
      height.setX(i, Math.max(0.3, cell.height))
    }
    cells.count = contact.count = n
    cells.instanceMatrix.needsUpdate = contact.instanceMatrix.needsUpdate = cells.instanceColor!.needsUpdate = height.needsUpdate = true

    const half = view.d * 0.5
    sun.target.position.set(view.x, 0, view.z)
    sun.position.set(view.x - 38, 70, view.z - 26)
    Object.assign(sun.shadow.camera, { left: -half, right: half, top: half, bottom: -half, near: 5, far: 200 })
    sun.shadow.camera.updateProjectionMatrix()

    renderer.setClearColor(background)
    if (canvas.width !== w || canvas.height !== h) renderer.setSize(w, h, false)
    aim(view, w, h)
    renderer.render(scene, camera)
    return canvas
  }

  // Some devices cannot compare depths in a texture: there an empty ground lies in the shade. They get the other kind of shadow.
  const pixel = new Uint8Array(4)
  const gl = renderer.getContext()
  shot(8, 8, { x: 0, y: 0, z: 0, el: 60, az: 0, d: 60, ox: 0, oy: 0 }, color('#fff'), [])
  gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
  if (pixel[0] < 250) {
    renderer.shadowMap.type = THREE.VSMShadowMap
    sun.shadow.map?.dispose()
    sun.shadow.map = null
    material.needsUpdate = shade.material.needsUpdate = true
  }
  return { shot, fit }
}
