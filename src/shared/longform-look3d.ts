/**
 * A style's 3D look (docs/LONGFORM_NEXT_PLAN.md Phase 6): style.json's `look3d`, which lets a video use a
 * few flat cartoon 3D shots and sets how they look. Colours are palette roles, with `.shadow` for a role's
 * shadow colour. Read tolerantly: a missing part takes the default, a wrong one is reported.
 */

export interface StyleLook3d {
  /** 2–5 light levels (0–255), dark to light: the flat bands of the toon shading. */
  shadeSteps: number[]
  outline: { color: string; width: number }
  light: { direction: [number, number, number]; key: number; ambient: number }
  /** The palette role for each part of a scene: background, body, accent, particles, warm… */
  roles: Record<string, string>
  limits: { shotsPerChapter: number; maxSeconds: number; maxBodies: number; maxPieces: number }
}

export const LOOK3D_DEFAULTS: StyleLook3d = {
  shadeSteps: [90, 170, 255],
  outline: { color: 'deep.shadow', width: 0.035 },
  light: { direction: [4, 6, 5], key: 2.2, ambient: 0.55 },
  roles: { background: 'deep', body: 'primary', accent: 'highlight', particles: 'energy', warm: 'warm' },
  limits: { shotsPerChapter: 3, maxSeconds: 12, maxBodies: 10, maxPieces: 300 }
}

const ROLE_NAME = /^[A-Za-z][\w-]{0,30}$/
const COLOUR_REF = /^([A-Za-z][\w-]{0,40})(\.shadow)?$/

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function number(value: unknown, min: number, max: number, fallback: number, label: string, problems: string[]): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    problems.push(`look3d ${label} should be a number from ${min} to ${max}`)
    return fallback
  }
  return value
}

/**
 * The checked look and what is wrong with it. `palette` holds the style's palette roles and which have a
 * shadow; a colour naming a role the palette doesn't have is reported (the render would show magenta).
 */
export function checkedLook3d(raw: unknown, palette: { key: string; shadow: boolean }[]): { look: StyleLook3d | null; problems: string[] } {
  if (raw === undefined || raw === null) return { look: null, problems: [] }
  const value = record(raw)
  if (!value) return { look: null, problems: ['look3d should be an object'] }
  const problems: string[] = []
  const known = new Map(palette.map((entry) => [entry.key, entry.shadow]))
  const colour = (ref: unknown, fallback: string, label: string): string => {
    const match = typeof ref === 'string' ? COLOUR_REF.exec(ref) : null
    if (!match) {
      if (ref !== undefined) problems.push(`look3d ${label} should name a palette role, like “primary” or “deep.shadow”`)
      return fallback
    }
    if (!known.has(match[1])) problems.push(`look3d ${label} names “${match[1]}”, which the palette doesn’t have`)
    else if (match[2] && !known.get(match[1])) problems.push(`look3d ${label} names the shadow of “${match[1]}”, which has no shadow colour`)
    return ref as string
  }

  let shadeSteps = LOOK3D_DEFAULTS.shadeSteps
  if (value.shadeSteps !== undefined) {
    const steps = Array.isArray(value.shadeSteps) ? value.shadeSteps : []
    if (steps.length >= 2 && steps.length <= 5 && steps.every((step) => typeof step === 'number' && Number.isFinite(step) && step >= 0 && step <= 255)) shadeSteps = steps.map((step) => Math.round(step as number))
    else problems.push('look3d shadeSteps should be 2 to 5 light levels from 0 to 255')
  }

  const outline = record(value.outline) ?? {}
  const light = record(value.light) ?? {}
  const direction = Array.isArray(light.direction) && light.direction.length === 3 && light.direction.every((part) => typeof part === 'number' && Number.isFinite(part) && Math.abs(part) <= 100)
    ? light.direction as [number, number, number]
    : (light.direction === undefined ? LOOK3D_DEFAULTS.light.direction : (problems.push('look3d light.direction should be three numbers, like [4, 6, 5]'), LOOK3D_DEFAULTS.light.direction))

  const roles: Record<string, string> = {}
  const rawRoles = record(value.roles)
  if (value.roles !== undefined && !rawRoles) problems.push('look3d roles should be an object, like { "body": "primary" }')
  for (const [name, fallback] of Object.entries(LOOK3D_DEFAULTS.roles)) {
    roles[name] = colour(rawRoles?.[name], fallback, `roles.${name}`)
  }
  for (const [name, ref] of Object.entries(rawRoles ?? {}).slice(0, 20)) {
    if (name in roles) continue
    if (!ROLE_NAME.test(name)) { problems.push(`look3d roles has an odd name “${name.slice(0, 30)}”`); continue }
    roles[name] = colour(ref, '', `roles.${name}`)
  }

  const limits = record(value.limits) ?? {}
  const whole = (raw: unknown, min: number, max: number, fallback: number, label: string): number => Math.round(number(raw, min, max, fallback, `limits.${label}`, problems))
  return {
    look: {
      shadeSteps,
      outline: { color: colour(outline.color, LOOK3D_DEFAULTS.outline.color, 'outline.color'), width: number(outline.width, 0.005, 0.3, LOOK3D_DEFAULTS.outline.width, 'outline.width', problems) },
      light: { direction, key: number(light.key, 0, 10, LOOK3D_DEFAULTS.light.key, 'light.key', problems), ambient: number(light.ambient, 0, 5, LOOK3D_DEFAULTS.light.ambient, 'light.ambient', problems) },
      roles,
      // The ceilings leave room for a style whose own 3D engine draws every shot (kit/ricks3d, kit/fern3d).
      limits: {
        shotsPerChapter: whole(limits.shotsPerChapter, 0, 20, LOOK3D_DEFAULTS.limits.shotsPerChapter, 'shotsPerChapter'),
        maxSeconds: whole(limits.maxSeconds, 1, 60, LOOK3D_DEFAULTS.limits.maxSeconds, 'maxSeconds'),
        maxBodies: whole(limits.maxBodies, 1, 500, LOOK3D_DEFAULTS.limits.maxBodies, 'maxBodies'),
        maxPieces: whole(limits.maxPieces, 0, 2000, LOOK3D_DEFAULTS.limits.maxPieces, 'maxPieces')
      }
    },
    problems
  }
}

/**
 * A starting look for a style that has none, mapped to its own palette: each default role's name when the
 * palette has it, otherwise the role whose description says so, otherwise palette order.
 */
export function defaultLook3d(palette: { key: string; shadow: boolean; role: string }[]): StyleLook3d {
  const used = new Set<string>()
  const pick = (name: string, words: RegExp): string => {
    const chosen = palette.find((entry) => entry.key === name && !used.has(entry.key))
      ?? palette.find((entry) => words.test(entry.role) && !used.has(entry.key))
      ?? palette.find((entry) => !used.has(entry.key))
      ?? palette[0]
    if (chosen) used.add(chosen.key)
    return chosen?.key ?? name
  }
  const background = pick('deep', /background|night|dark/i)
  const body = pick('primary', /primary|main|structure|cell/i)
  const accent = pick('highlight', /highlight|accent|yellow|reveal/i)
  const particles = pick('energy', /energy|particle|cyan|spark/i)
  const warm = pick('warm', /warm|orange|warning/i)
  const backgroundHasShadow = palette.find((entry) => entry.key === background)?.shadow === true
  return {
    ...LOOK3D_DEFAULTS,
    outline: { ...LOOK3D_DEFAULTS.outline, color: backgroundHasShadow ? `${background}.shadow` : background },
    roles: { background, body, accent, particles, warm }
  }
}
