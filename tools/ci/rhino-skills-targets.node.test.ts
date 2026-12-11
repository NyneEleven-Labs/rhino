import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { checkSkillsLock } from '../check-skills-lock.ts'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

function readRepoFile(relativePath: string): string {
	return readFileSync(path.join(repoRoot, relativePath), 'utf8')
}

const rhinoSkillFiles = [
	'.agents/skills/ship-pr/SKILL.md',
	'.agents/skills/rhino-ship-pr/SKILL.md',
	'.agents/skills/rhino-friction/SKILL.md',
	'.agents/skills/file-friction/SKILL.md',
	'packages/cli/.agents/skills/ship-pr/SKILL.md',
] as const

const rhinoDocFiles = [
	'packages/cli/AGENTS.md',
	'docs/contributing/friction-log.md',
	'docs/contributing/cloud-agents.md',
	'docs/contributing/index.md',
	'docs/contributing/rhino.md',
] as const

test('no cameron-nye/ repository references remain in Rhino skills or docs', () => {
	const offendingFiles = [...rhinoSkillFiles, ...rhinoDocFiles].filter(
		(relativePath) => readRepoFile(relativePath).includes('cameron-nye/'),
	)
	expect(offendingFiles).toEqual([])
})

test('ship-pr, rhino-ship-pr, and file-friction target NyneEleven-Labs/rhino and keep Kent/Discord bans', () => {
	const shipPr = readRepoFile('.agents/skills/ship-pr/SKILL.md')
	expect(shipPr).toContain('NyneEleven-Labs/rhino')
	expect(shipPr).toContain('@kentcdodds/ship-pr')
	expect(shipPr).toContain('@kentcdodds/friction-log')
	expect(shipPr).toContain('kody-hq/kody')
	expect(shipPr).toContain('Discord')

	const rhinoShipPr = readRepoFile('.agents/skills/rhino-ship-pr/SKILL.md')
	expect(rhinoShipPr).toContain('NyneEleven-Labs/rhino')
	expect(rhinoShipPr).toContain('NyneEleven-Labs/rhino-factory')
	expect(rhinoShipPr).toContain('@kentcdodds/ship-pr')
	expect(rhinoShipPr).toContain('@kentcdodds/friction-log')
	expect(rhinoShipPr).toContain('@kentcdodds/discord')
	expect(rhinoShipPr).toContain('Discord')
	expect(rhinoShipPr).toMatch(/author login\s+`cameron-nye`/)

	const fileFriction = readRepoFile('.agents/skills/file-friction/SKILL.md')
	expect(fileFriction).toContain('NyneEleven-Labs/rhino')
	expect(fileFriction).toContain('NyneEleven-Labs/rhino-factory')
	expect(fileFriction).toContain('@kentcdodds/friction-log')
	expect(fileFriction).toContain('@kentcdodds/ship-pr')
	expect(fileFriction).toContain('kody-hq/kody')
	expect(fileFriction).toContain('Discord')

	const cliShipPr = readRepoFile('packages/cli/.agents/skills/ship-pr/SKILL.md')
	expect(cliShipPr).toContain('NyneEleven-Labs/rhino')
	expect(cliShipPr).toContain('@kentcdodds/ship-pr')
	expect(cliShipPr).toContain('Discord')

	const rhinoDoc = readRepoFile('docs/contributing/rhino.md')
	expect(rhinoDoc).toContain('`cameron-nye`')
	expect(rhinoDoc).not.toContain('friction-skipped')
})

test('rhino-friction routes by scope, guards repo writes, keeps bans, and uses only the friction label', () => {
	const rhinoFriction = readRepoFile('.agents/skills/rhino-friction/SKILL.md')

	expect(rhinoFriction).toContain('NyneEleven-Labs/rhino')
	expect(rhinoFriction).toContain('NyneEleven-Labs/rhino-factory')
	expect(rhinoFriction).toMatch(
		/Rhino-app\s+friction\s+belongs\s+in\s+`NyneEleven-Labs\/rhino`/i,
	)
	expect(rhinoFriction).toMatch(
		/Harness\s+or\s+factory\s+friction\s+belongs\s+in\s+`NyneEleven-Labs\/rhino-factory`/i,
	)

	expect(rhinoFriction).toContain(
		'gh repo view <target> --json nameWithOwner --jq .nameWithOwner',
	)
	expect(rhinoFriction).toMatch(/Refuse\s+any\s+other\s+repository\./)

	expect(rhinoFriction).toContain('@kentcdodds/friction-log')
	expect(rhinoFriction).toContain('@kentcdodds/github')
	expect(rhinoFriction).toContain('@kentcdodds/ship-pr')
	expect(rhinoFriction).toContain('kody-hq/kody')
	expect(rhinoFriction).toContain('kentcdodds/mediarss')
	expect(rhinoFriction).toContain('Discord')

	expect(rhinoFriction).toContain('--label friction')
	expect(rhinoFriction).not.toContain('friction-skipped')
	expect(rhinoFriction).toContain('**Product decision.**')
	expect(rhinoFriction).toContain('**Recommendation**')
})

test('skills-lock.json matches the committed ship-pr skill folder', async () => {
	const result = await checkSkillsLock(repoRoot)
	expect(result).toEqual({ ok: true, errors: [] })
})
