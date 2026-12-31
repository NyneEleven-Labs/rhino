import { expect, test } from 'vitest'
import plugin from './local-plugin.js'

type Diagnostic = { messageId: string }
type RuleContext = {
	filename: string
	report: (diagnostic: Diagnostic) => void
}
type RuleVisitor = Record<string, (node: Record<string, unknown>) => void>

function runVisitor(
	ruleName: keyof typeof plugin.rules,
	filename: string,
	visitorName: string,
	node: Record<string, unknown>,
): Array<string> {
	const reported: Array<string> = []
	const context: RuleContext = {
		filename,
		report(diagnostic) {
			reported.push(diagnostic.messageId)
		},
	}
	const visitors: RuleVisitor = plugin.rules[ruleName].createOnce(context)
	visitors[visitorName]?.(node)
	return reported
}

test('start/client oxlint rules normalize Windows backslash paths', () => {
	const sourceFile =
		'C:\\repo\\packages\\worker\\start\\components\\example.tsx'
	const clientFile = 'C:\\repo\\packages\\worker\\client\\example.tsx'
	const testFile =
		'C:\\repo\\packages\\worker\\start\\components\\example.test.tsx'

	const inputNode = {
		name: { type: 'JSXIdentifier', name: 'input' },
		attributes: [],
	}
	expect(
		runVisitor(
			'no-raw-form-control',
			sourceFile,
			'JSXOpeningElement',
			inputNode,
		),
	).toEqual(['useComponent'])
	expect(
		runVisitor(
			'no-raw-form-control',
			'C:\\repo\\packages\\worker\\start\\components\\input.tsx',
			'JSXOpeningElement',
			inputNode,
		),
	).toEqual([])
	expect(
		runVisitor('no-raw-form-control', testFile, 'JSXOpeningElement', inputNode),
	).toEqual([])

	const dialogNode = {
		name: { type: 'JSXIdentifier', name: 'dialog' },
		attributes: [],
	}
	expect(
		runVisitor('no-raw-dialog', sourceFile, 'JSXOpeningElement', dialogNode),
	).toEqual(['useDialog'])
	expect(
		runVisitor('no-raw-dialog', testFile, 'JSXOpeningElement', dialogNode),
	).toEqual([])

	const effectImport = {
		source: { value: 'react' },
		specifiers: [{ type: 'ImportSpecifier', imported: { name: 'useEffect' } }],
	}
	expect(
		runVisitor('no-bare-effect', sourceFile, 'ImportDeclaration', effectImport),
	).toEqual(['useAlternative'])
	expect(
		runVisitor(
			'no-bare-effect',
			'C:\\repo\\packages\\worker\\start\\lib\\primitives.ts',
			'ImportDeclaration',
			effectImport,
		),
	).toEqual([])

	const tableNode = {
		name: { type: 'JSXIdentifier', name: 'table' },
		attributes: [],
	}
	expect(
		runVisitor('no-raw-table', clientFile, 'JSXOpeningElement', tableNode),
	).toEqual(['useTable'])
	expect(
		runVisitor('no-raw-table', testFile, 'JSXOpeningElement', tableNode),
	).toEqual([])

	const menuImport = {
		source: { value: '@base-ui/react/menu' },
	}
	expect(
		runVisitor('no-raw-overlay', sourceFile, 'ImportDeclaration', menuImport),
	).toEqual(['useShared'])
	expect(
		runVisitor(
			'no-raw-overlay',
			'C:\\repo\\packages\\worker\\start\\components\\menu.tsx',
			'ImportDeclaration',
			menuImport,
		),
	).toEqual([])

	const buttonWithCss = {
		name: { type: 'JSXIdentifier', name: 'button' },
		attributes: [
			{
				type: 'JSXAttribute',
				name: { type: 'JSXIdentifier', name: 'css' },
				value: {
					type: 'JSXExpressionContainer',
					expression: {
						type: 'CallExpression',
						callee: { type: 'Identifier', name: 'getButtonCss' },
					},
				},
			},
		],
	}
	expect(
		runVisitor(
			'no-raw-button-style',
			sourceFile,
			'JSXOpeningElement',
			buttonWithCss,
		),
	).toEqual(['useButton'])
	expect(
		runVisitor(
			'no-raw-button-style',
			'C:\\repo\\packages\\worker\\start\\components\\button.tsx',
			'JSXOpeningElement',
			buttonWithCss,
		),
	).toEqual([])

	const gapProperty = {
		type: 'Property',
		key: { type: 'Identifier', name: 'gap' },
		value: { type: 'Literal', value: '12px' },
	}
	expect(
		runVisitor('prefer-spacing-tokens', sourceFile, 'Property', gapProperty),
	).toEqual(['useToken'])
	expect(
		runVisitor('prefer-spacing-tokens', testFile, 'Property', gapProperty),
	).toEqual([])

	const buttonNode = {
		name: { type: 'JSXIdentifier', name: 'button' },
		attributes: [],
	}
	expect(
		runVisitor(
			'prefer-shared-button',
			sourceFile,
			'JSXOpeningElement',
			buttonNode,
		),
	).toEqual(['useButton'])
	expect(
		runVisitor(
			'prefer-shared-button',
			'C:\\repo\\packages\\worker\\start\\components\\button.tsx',
			'JSXOpeningElement',
			buttonNode,
		),
	).toEqual([])
})

test('no-string-url-parsing normalizes Windows backslash paths', () => {
	const urlCall = {
		callee: {
			type: 'MemberExpression',
			computed: false,
			object: { type: 'Identifier', name: 'url' },
			property: { type: 'Identifier', name: 'split' },
		},
		arguments: [{ type: 'Literal', value: '?' }],
	}
	expect(
		runVisitor(
			'no-string-url-parsing',
			'C:\\repo\\packages\\worker\\src\\example.test.ts',
			'CallExpression',
			urlCall,
		),
	).toEqual([])
	expect(
		runVisitor(
			'no-string-url-parsing',
			'C:\\repo\\packages\\worker\\src\\example.test.dir\\script',
			'CallExpression',
			urlCall,
		),
	).toEqual(['stringUrlParsing'])
})
