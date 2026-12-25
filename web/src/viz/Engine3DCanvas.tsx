// Lazy-loaded interactive Three.js 3D viewport for NOVA.
// Uses OrthographicCamera (NEVER PerspectiveCamera) for true engineering projections,
// isolates mobile/tablet touch gestures (touch-action: none), and disposes all WebGL resources cleanly.

import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { MATH_SURFACES, type EngProjection, type EngShape, type MathSurfaceId } from './vizConfig'

export interface Engine3DProps {
  mode: 'engineering_3d' | 'math_3d'
  shape?: EngShape
  projection?: EngProjection
  showEdges?: boolean
  showDims?: boolean
  customContour?: [number, number][]
  customDepth?: number
  functionId?: MathSurfaceId
  showAxes?: boolean
  resetTick?: number
}

function makeTextSprite(text: string, color = '#1e293b', bg = 'rgba(255,255,255,0.92)', fontSize = 24): THREE.Sprite {
  const c = document.createElement('canvas')
  c.width = text.length <= 2 ? 96 : 256
  c.height = 64
  const ctx = c.getContext('2d')!
  ctx.fillStyle = bg
  ctx.beginPath()
  ctx.roundRect(6, 8, c.width - 12, 48, 12)
  ctx.fill()
  ctx.strokeStyle = 'rgba(30,41,59,0.22)'
  ctx.lineWidth = 2
  ctx.stroke()
  ctx.fillStyle = color
  ctx.font = `bold ${fontSize}px ui-sans-serif, system-ui, sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, c.width / 2, 33)
  const tex = new THREE.CanvasTexture(c)
  const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true })
  const sp = new THREE.Sprite(mat)
  sp.scale.set(1.6, 0.4, 1)
  return sp
}

function buildEngineeringGeometry(shape: EngShape, customContour?: [number, number][], customDepth = 36): { geo: THREE.BufferGeometry; dims: [string, [number, number, number]][] } {
  // Custom hand-drawn notebook sketch -> REAL extruded 3D solid!
  if (shape === 'custom' && customContour && customContour.length >= 3) {
    const s = new THREE.Shape()
    s.moveTo(customContour[0][0], customContour[0][1])
    for (let i = 1; i < customContour.length; i++) s.lineTo(customContour[i][0], customContour[i][1])
    s.closePath()
    const dUnits = Math.max(0.4, Math.min(4.0, customDepth / 18))
    const geo = new THREE.ExtrudeGeometry(s, { depth: dUnits, bevelEnabled: false })
    geo.translate(0, 0, -dUnits / 2)
    geo.computeBoundingBox()
    const bb = geo.boundingBox!
    const wMm = Math.round((bb.max.x - bb.min.x) * 18)
    const hMm = Math.round((bb.max.y - bb.min.y) * 18)
    return {
      geo,
      dims: [
        [`W ≈ ${wMm} mm`, [(bb.min.x + bb.max.x) / 2, bb.min.y - 0.45, bb.max.z + 0.25]],
        [`H ≈ ${hMm} mm`, [bb.min.x - 0.65, (bb.min.y + bb.max.y) / 2, bb.max.z + 0.25]],
        [`D = ${Math.round(customDepth)} mm`, [bb.max.x + 0.65, bb.min.y - 0.1, 0]],
      ],
    }
  }
  // All coordinates scaled ~1 unit = 15 mm for clean orthographic framing
  if (shape === 'l_block') {
    const s = new THREE.Shape()
    // L-profile: 4 × 3.33 units (60×50 mm), thickness 1.33 units (20 mm), extruded depth 2.66 (40 mm)
    s.moveTo(-2.0, -1.65)
    s.lineTo(2.0, -1.65)
    s.lineTo(2.0, -0.35)
    s.lineTo(-0.65, -0.35)
    s.lineTo(-0.65, 1.65)
    s.lineTo(-2.0, 1.65)
    s.closePath()
    const geo = new THREE.ExtrudeGeometry(s, { depth: 2.6, bevelEnabled: false })
    geo.translate(0, 0, -1.3)
    return {
      geo,
      dims: [
        ['W = 60 mm', [0, -2.1, 1.45]],
        ['H = 50 mm', [-2.6, 0, 1.45]],
        ['D = 40 mm', [2.45, -1.65, 0]],
        ['t = 20 mm', [-1.3, 2.05, 1.45]],
      ],
    }
  }
  if (shape === 'stepped_block') {
    const s = new THREE.Shape()
    s.moveTo(-2.2, -1.5)
    s.lineTo(2.2, -1.5)
    s.lineTo(2.2, -0.5)
    s.lineTo(0.7, -0.5)
    s.lineTo(0.7, 0.5)
    s.lineTo(-0.75, 0.5)
    s.lineTo(-0.75, 1.5)
    s.lineTo(-2.2, 1.5)
    s.closePath()
    const geo = new THREE.ExtrudeGeometry(s, { depth: 2.4, bevelEnabled: false })
    geo.translate(0, 0, -1.2)
    return {
      geo,
      dims: [
        ['66 mm', [0, -1.95, 1.35]],
        ['48 mm', [-2.65, 0, 1.35]],
        ['36 mm', [2.65, -1.5, 0]],
      ],
    }
  }
  if (shape === 'cube') {
    return {
      geo: new THREE.BoxGeometry(2.6, 2.6, 2.6),
      dims: [
        ['40 mm', [0, -1.75, 1.45]],
        ['40 mm', [-1.85, 0, 1.45]],
        ['40 mm', [1.85, -1.35, 0]],
      ],
    }
  }
  if (shape === 'cuboid') {
    return {
      geo: new THREE.BoxGeometry(3.8, 2.2, 1.9),
      dims: [
        ['60 mm', [0, -1.55, 1.15]],
        ['36 mm', [-2.4, 0, 1.15]],
        ['30 mm', [2.4, -1.15, 0]],
      ],
    }
  }
  return {
    geo: new THREE.CylinderGeometry(1.4, 1.4, 3.3, 40),
    dims: [
      ['Ø 44 mm', [0, 2.05, 0]],
      ['H = 52 mm', [2.05, 0, 0]],
    ],
  }
}

function buildMathSurface(functionId: MathSurfaceId): { meshGeo: THREE.BufferGeometry; wireGeo: THREE.WireframeGeometry } {
  const def = MATH_SURFACES.find((m) => m.id === functionId) ?? MATH_SURFACES[0]
  const seg = 32
  const r = def.range
  const meshGeo = new THREE.PlaneGeometry(r * 2, r * 2, seg, seg)
  const pos = meshGeo.attributes.position as THREE.BufferAttribute
  const colors = new Float32Array(pos.count * 3)
  let minZ = Infinity, maxZ = -Infinity
  const zs: number[] = []
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i)
    const y = pos.getY(i)
    const z = def.fn(x, y) * def.zScale
    zs.push(z)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
    // Map math (x, y, z) -> Three.js (x, z_up, -y)
    pos.setXYZ(i, x, z, -y)
  }
  const span = Math.max(0.001, maxZ - minZ)
  const col = new THREE.Color()
  for (let i = 0; i < pos.count; i++) {
    const t = (zs[i] - minZ) / span
    col.setHSL(0.62 - t * 0.45, 0.72, 0.52)
    colors[i * 3] = col.r
    colors[i * 3 + 1] = col.g
    colors[i * 3 + 2] = col.b
  }
  meshGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  meshGeo.computeVertexNormals()
  const wireGeo = new THREE.WireframeGeometry(meshGeo)
  return { meshGeo, wireGeo }
}

function applyCameraView(camera: THREE.OrthographicCamera, controls: OrbitControls, proj: EngProjection, isMath: boolean) {
  const d = 8
  camera.zoom = isMath ? 0.68 : 1.0
  if (proj === 'front') {
    camera.position.set(0, 0, d)
    camera.up.set(0, 1, 0)
  } else if (proj === 'top') {
    camera.position.set(0, d, 0.001)
    camera.up.set(0, 0, -1)
  } else if (proj === 'side') {
    camera.position.set(d, 0, 0)
    camera.up.set(0, 1, 0)
  } else {
    // True Isometric (120° equal-axis separation in screen space!)
    camera.position.set(d, d, d)
    camera.up.set(0, 1, 0)
  }
  camera.lookAt(0, 0, 0)
  camera.updateProjectionMatrix()
  controls.target.set(0, 0, 0)
  controls.enableRotate = proj === 'free' || isMath
  controls.update()
}

export default function Engine3DCanvas({
  mode,
  shape = 'l_block',
  projection = 'isometric',
  showEdges = true,
  showDims = true,
  customContour,
  customDepth = 36,
  functionId = 'paraboloid',
  showAxes = true,
  resetTick = 0,
}: Engine3DProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const sceneRef = useRef<{
    camera: THREE.OrthographicCamera
    controls: OrbitControls
  } | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const w = Math.max(240, host.clientWidth || 420)
    const h = Math.max(220, host.clientHeight || 320)
    const aspect = w / h
    const frustum = 6.2

    const scene = new THREE.Scene()
    scene.background = new THREE.Color('#f8fafc')

    const camera = new THREE.OrthographicCamera(
      (-frustum * aspect) / 2,
      (frustum * aspect) / 2,
      frustum / 2,
      -frustum / 2,
      0.1,
      100,
    )

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setSize(w, h)
    host.innerHTML = ''
    host.appendChild(renderer.domElement)
    renderer.domElement.style.touchAction = 'none'
    renderer.domElement.style.display = 'block'

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.minZoom = 0.5
    controls.maxZoom = 3.2
    controls.enablePan = false
    sceneRef.current = { camera, controls }

    // Crisp CAD studio lighting: clearly separates top, front, side, and shadow faces!
    scene.add(new THREE.HemisphereLight(0xf8fafc, 0x334155, 0.72))
    const key = new THREE.DirectionalLight(0xfffbeb, 1.15)
    key.position.set(7, 13, 9)
    scene.add(key)
    const fill = new THREE.DirectionalLight(0xbfdbfe, 0.48)
    fill.position.set(-9, -2, -7)
    scene.add(fill)

    const disposables: { dispose(): void }[] = []

    if (mode === 'engineering_3d') {
      const grid = new THREE.GridHelper(10, 10, 0xcbd5e1, 0xe2e8f0)
      grid.position.y = -2.2
      scene.add(grid)
      disposables.push(grid.geometry, grid.material as THREE.Material)

      const { geo, dims } = buildEngineeringGeometry(shape, customContour, customDepth)
      // Distinct engineering face colors by normal direction: Top = light sky, Front/Back = crisp blue, Sides = teal-slate, Bottom = dark slate!
      const nonIdx = geo.index ? geo.toNonIndexed() : geo
      nonIdx.computeVertexNormals()
      const nAttr = nonIdx.attributes.normal as THREE.BufferAttribute
      const fColors = new Float32Array(nAttr.count * 3)
      const cTop = new THREE.Color(0xbae6fd)    // bright sky blue (over / top)
      const cFront = new THREE.Color(0x60a5fa)  // clear CAD blue (front / back)
      const cSide = new THREE.Color(0x38bdf8)   // cyan-blue (left / right sides)
      const cBot = new THREE.Color(0x334155)    // dark slate (under / bottom)
      for (let i = 0; i < nAttr.count; i++) {
        const nx = Math.abs(nAttr.getX(i)), ny = nAttr.getY(i), nz = Math.abs(nAttr.getZ(i))
        const col = ny > 0.6 ? cTop : ny < -0.6 ? cBot : nz >= nx ? cFront : cSide
        fColors[i * 3] = col.r; fColors[i * 3 + 1] = col.g; fColors[i * 3 + 2] = col.b
      }
      nonIdx.setAttribute('color', new THREE.BufferAttribute(fColors, 3))
      const mat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        metalness: 0.04,
        roughness: 0.62,
        flatShading: shape !== 'cylinder',
      })
      const mesh = new THREE.Mesh(nonIdx, mat)
      scene.add(mesh)
      disposables.push(nonIdx, mat)
      if (nonIdx !== geo) disposables.push(geo)

      if (showEdges) {
        const edges = new THREE.EdgesGeometry(geo, 16)
        const lineMat = new THREE.LineBasicMaterial({ color: 0x0f172a })
        scene.add(new THREE.LineSegments(edges, lineMat))
        disposables.push(edges, lineMat)
      }
      if (showDims) {
        for (const [label, [x, y, z]] of dims) {
          const sp = makeTextSprite(label)
          sp.position.set(x, y, z)
          scene.add(sp)
          disposables.push(sp.material.map!, sp.material)
        }
      }
    } else {
      const { meshGeo, wireGeo } = buildMathSurface(functionId)
      const surfMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        side: THREE.DoubleSide,
        roughness: 0.55,
        metalness: 0.05,
        transparent: true,
        opacity: 0.9,
      })
      scene.add(new THREE.Mesh(meshGeo, surfMat))
      const wireMat = new THREE.LineBasicMaterial({ color: 0x0f172a, transparent: true, opacity: 0.18 })
      scene.add(new THREE.LineSegments(wireGeo, wireMat))
      disposables.push(meshGeo, surfMat, wireGeo, wireMat)
    }

    if (mode === 'math_3d' && showAxes) {
      const axes = new THREE.AxesHelper(3.0)
      scene.add(axes)
      disposables.push(axes.geometry, axes.material as THREE.Material)
      for (const [lbl, pos, col] of [
        ['X', [3.2, 0, 0], '#dc2626'],
        ['Z', [0, 3.2, 0], '#16a34a'],
        ['Y', [0, 0, -3.2], '#2563eb'],
      ] as [string, [number, number, number], string][]) {
        const sp = makeTextSprite(lbl, col, 'rgba(255,255,255,0.95)', 36)
        sp.scale.set(0.62, 0.42, 1)
        sp.position.set(...pos)
        scene.add(sp)
        disposables.push(sp.material.map!, sp.material)
      }
    }

    applyCameraView(camera, controls, mode === 'math_3d' ? 'free' : projection, mode === 'math_3d')

    let raf = 0
    const tick = () => {
      raf = requestAnimationFrame(tick)
      controls.update()
      renderer.render(scene, camera)
    }
    tick()

    const ro = new ResizeObserver(() => {
      const nw = Math.max(240, host.clientWidth || 420)
      const nh = Math.max(220, host.clientHeight || 320)
      const na = nw / nh
      camera.left = (-frustum * na) / 2
      camera.right = (frustum * na) / 2
      camera.top = frustum / 2
      camera.bottom = -frustum / 2
      camera.updateProjectionMatrix()
      renderer.setSize(nw, nh)
    })
    ro.observe(host)

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      controls.dispose()
      for (const d of disposables) d.dispose()
      renderer.dispose()
      sceneRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, shape, showEdges, showDims, customContour, customDepth, functionId, showAxes])

  useEffect(() => {
    const s = sceneRef.current
    if (!s) return
    applyCameraView(s.camera, s.controls, mode === 'math_3d' ? 'free' : projection, mode === 'math_3d')
  }, [projection, resetTick, mode])

  return (
    <div
      ref={hostRef}
      className="viz-3d-host"
      data-testid="viz-3d-canvas"
      style={{ touchAction: 'none' }}
      onPointerDown={(e) => e.stopPropagation()}
    />
  )
}
