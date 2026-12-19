/**
 * Checks the repository rules that no compiler or lint rule sees: how CI
 * workflows hold credentials and actions, and how dependencies are pinned.
 * Each failure reads `<what>. <why>. Fix: <step>`.
 *
 * Run it with `node scripts/check-policy.ts`; `pnpm guard` runs it after semguard.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const failures: Array<string> = []
const fail = (where: string, message: string) => failures.push(`${where}: ${message}`)

// Workflows

const workflowDir = '.github/workflows'
for (const name of readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file))) {
  const path = join(workflowDir, name)
  const lines = readFileSync(path, 'utf8').split('\n')

  const permissions = lines.findIndex((line) => line === 'permissions:')
  if (
    permissions === -1 ||
    lines[permissions + 1] !== '  contents: read' ||
    /^ {2}\S/.test(lines[permissions + 2] ?? '')
  ) {
    fail(
      path,
      'Top-level `permissions` is not exactly `contents: read`. A wider default gives every job write access to the repository. Fix: set `permissions:` to `contents: read` and widen it in the one job that needs more.',
    )
  }

  // An `env:` block at the top level (indent 0) or on a job (indent 4) hands
  // its secrets to every step, including third-party actions.
  let envIndent: number | undefined
  lines.forEach((line, index) => {
    const indent = line.length - line.trimStart().length
    if (envIndent !== undefined && line.trim() !== '' && indent <= envIndent) envIndent = undefined
    if (/^( {4})?env:\s*$/.test(line)) envIndent = indent
    else if (envIndent !== undefined && line.includes('secrets.')) {
      fail(
        `${path}:${index + 1}`,
        'A secret sits in a workflow or job `env` block. Every step in its scope, including third-party actions, can read it. Fix: move it to the `env` of the step that uses it.',
      )
    }

    const uses = /^\s*(?:- )?uses:\s*(\S+)/.exec(line)?.[1]
    if (uses !== undefined && !uses.startsWith('./') && !/@[0-9a-f]{40}$/.test(uses)) {
      fail(
        `${path}:${index + 1}`,
        `\`${uses}\` is not pinned to a commit SHA. A tag can move to new code without a change in this repository. Fix: replace the tag with its commit SHA (\`git ls-remote https://github.com/<owner>/<repo> 'refs/tags/<tag>^{}'\`) and keep the tag in a comment.`,
      )
    }
  })
}

// Dependencies

const manifests = [
  'package.json',
  ...['apps', 'packages'].flatMap((dir) =>
    readdirSync(dir).map((name) => join(dir, name, 'package.json')),
  ),
]
const effectPin = /^ {2}effect: (\S+)$/m.exec(readFileSync('pnpm-workspace.yaml', 'utf8'))?.[1]

for (const path of manifests) {
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  const dependencies: Record<string, string> = {
    ...manifest.dependencies,
    ...manifest.devDependencies,
  }
  for (const [name, version] of Object.entries(dependencies)) {
    if (version.startsWith('workspace:')) continue
    if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
      fail(
        path,
        `\`${name}\` uses the range \`${version}\`. A range lets an install pick a version nobody reviewed. Fix: pin the exact version, as in \`pnpm add --save-exact ${name}@<version>\`.`,
      )
    }
    if (name === 'typescript') {
      fail(
        path,
        '`typescript` is a dependency. `tsrs` and `effect-tsgo tsrs` are the only type checkers here. Fix: remove `typescript` and run `pnpm typecheck`.',
      )
    }
    if (name === 'effect' && version !== effectPin) {
      fail(
        path,
        `\`effect\` is \`${version}\`, but \`pnpm-workspace.yaml\` pins \`${effectPin}\`. Two Effect versions split one runtime into two. Fix: use \`${effectPin}\` in every manifest, or change the override and every manifest together.`,
      )
    }
  }
}

const lockfile = readFileSync('pnpm-lock.yaml', 'utf8')
const effectVersions = new Set(
  [...lockfile.matchAll(/^ {2}effect@([^:(]+)/gm)].map((match) => match[1]),
)
if (effectVersions.size > 1) {
  fail(
    'pnpm-lock.yaml',
    `The lockfile resolves Effect ${[...effectVersions].join(', ')}. Two Effect versions split one runtime into two. Fix: align the package that pulls the other version with the \`effect\` override in \`pnpm-workspace.yaml\`, then run \`pnpm install\`.`,
  )
}
if (/^ {2}typescript@/m.test(lockfile)) {
  fail(
    'pnpm-lock.yaml',
    'The lockfile installs `typescript`. `tsrs` and `effect-tsgo tsrs` are the only type checkers here. Fix: run `pnpm why typescript` and remove the package that installs it.',
  )
}

if (failures.length > 0) {
  console.error(failures.join('\n\n'))
  process.exit(1)
}
