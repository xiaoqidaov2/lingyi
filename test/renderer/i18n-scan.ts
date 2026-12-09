import { createRequire } from 'node:module';
import type * as Ts from 'typescript';

/**
 * 字典完整性扫描器（TRD §7.9 / NFR-09）。
 *
 * 只用仓库已有的 TypeScript 编译器做语法树解析，不新增依赖。三个纯函数分别负责：
 * - `parseDictionary`：从 `zh-CN.ts` 源码取出叶子键、对象节点与动态键白名单；
 * - `scanSource`：从一个 `.tsx` 源码里取出 `T.xxx` 静态键、`T.xxx[expr]` 动态根与裸文案；
 * - `dictionaryProblems`：把两边比对成「缺失键 / 未登记动态键」。
 */

type TsModule = typeof Ts;
type TsNode = Ts.Node;
type TsExpression = Ts.Expression;
type TsObjectExpression = Ts.ObjectLiteralExpression;

const require = createRequire(import.meta.url);
const ts = require('typescript') as TsModule;

export type DictionaryShape = {
  /** 所有可显示文案的叶子键，如 `app.name`、`phases`。 */
  leaves: string[];
  /** 所有对象节点，如 `app`、`candidateCard.status`。 */
  nodes: string[];
  /** 源码里显式登记的动态键根。 */
  dynamicKeys: string[];
};

export type RawTextHit = {
  file: string;
  kind: 'jsx-text' | 'string' | 'template' | 'attribute';
  text: string;
};

export type SourceScan = {
  staticKeys: string[];
  dynamicKeys: string[];
  rawText: RawTextHit[];
  usesDictionary: boolean;
};

export type DictionaryProblem = {
  file: string;
  key: string;
  reason: 'missing' | 'dynamic-not-registered' | 'dynamic-unknown';
};

const CJK = /[\u3400-\u9fff]/;
const LATIN_WORD = /[A-Za-z]{2,}/;
const VISIBLE_ATTRIBUTES = new Set([
  'aria-label',
  'aria-description',
  'title',
  'placeholder',
  'alt',
]);

function propertyName(name: Ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function unwrapExpression(node: TsExpression): TsExpression {
  if (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isTypeAssertionExpression(node)
  ) {
    return unwrapExpression(node.expression);
  }
  return node;
}

function flattenObject(
  object: TsObjectExpression,
  prefix: string,
  leaves: string[],
  nodes: string[],
): void {
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const name = propertyName(property.name);
    if (name === undefined) continue;
    const key = prefix === '' ? name : `${prefix}.${name}`;
    const value = unwrapExpression(property.initializer);
    if (ts.isObjectLiteralExpression(value)) {
      nodes.push(key);
      flattenObject(value, key, leaves, nodes);
    } else {
      leaves.push(key);
    }
  }
}

/** Parse `T` and `DYNAMIC_KEYS` out of the dictionary source without importing it. */
export function parseDictionary(source: string): DictionaryShape {
  const file = ts.createSourceFile(
    'zh-CN.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const leaves: string[] = [];
  const nodes: string[] = [];
  let dynamicKeys: string[] = [];

  const visit = (node: TsNode): void => {
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
        const value = unwrapExpression(declaration.initializer);
        if (declaration.name.text === 'T' && ts.isObjectLiteralExpression(value)) {
          flattenObject(value, '', leaves, nodes);
        }
        if (declaration.name.text === 'DYNAMIC_KEYS' && ts.isArrayLiteralExpression(value)) {
          dynamicKeys = value.elements.filter(ts.isStringLiteral).map((element) => element.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);

  return { leaves: [...new Set(leaves)], nodes: [...new Set(nodes)], dynamicKeys };
}

function importsDictionary(file: Ts.SourceFile): boolean {
  return file.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement)) return false;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) return false;
    if (!/(^|\/)i18n\/zh-CN\.js$/.test(statement.moduleSpecifier.text)) return false;
    const bindings = statement.importClause?.namedBindings;
    return (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some((element) => (element.propertyName ?? element.name).text === 'T')
    );
  });
}

/** `T.a.b` → `a.b`; `T.a[expr]` is handled by the caller through `node.expression`. */
function dictionaryPath(node: TsNode): string | null {
  if (ts.isIdentifier(node)) return node.text === 'T' ? '' : null;
  if (ts.isPropertyAccessExpression(node)) {
    const base = dictionaryPath(node.expression);
    if (base === null) return null;
    return base === '' ? node.name.text : `${base}.${node.name.text}`;
  }
  return null;
}

/**
 * Walk one TSX source. Dictionary lookups are recorded only in files that import `T`
 * from the i18n module, so unrelated `T` identifiers are not treated as keys.
 */
export function scanSource(fileName: string, source: string): SourceScan {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const usesDictionary = importsDictionary(file);
  const staticKeys = new Set<string>();
  const dynamicKeys = new Set<string>();
  const rawText: RawTextHit[] = [];

  const pushRaw = (kind: RawTextHit['kind'], text: string, allowLatin: boolean): void => {
    const normalized = text.replace(/\s+/g, ' ').trim();
    const visible = CJK.test(normalized) || (allowLatin && LATIN_WORD.test(normalized));
    if (normalized === '' || !visible) return;
    rawText.push({ file: fileName, kind, text: normalized });
  };

  const visit = (node: TsNode): void => {
    if (ts.isImportDeclaration(node)) return;

    if (ts.isPropertyAccessExpression(node)) {
      const path = dictionaryPath(node);
      if (path !== null && path !== '' && usesDictionary) {
        staticKeys.add(path);
        return;
      }
    }

    if (ts.isElementAccessExpression(node)) {
      const path = dictionaryPath(node.expression);
      if (path !== null && usesDictionary) {
        dynamicKeys.add(path);
        return;
      }
    }

    if (ts.isJsxText(node)) {
      pushRaw('jsx-text', node.text, true);
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      pushRaw('string', node.text, false);
    }

    if (ts.isTemplateExpression(node)) {
      const tail = node.templateSpans.map((span) => `\${…}${span.literal.text}`).join('');
      pushRaw('template', `${node.head.text}${tail}`, false);
    }

    if (ts.isJsxAttribute(node)) {
      if (node.initializer !== undefined && ts.isStringLiteral(node.initializer)) {
        if (VISIBLE_ATTRIBUTES.has(node.name.getText(file))) {
          pushRaw('attribute', node.initializer.text, true);
        }
      } else {
        ts.forEachChild(node, visit);
      }
      return;
    }

    ts.forEachChild(node, visit);
  };
  visit(file);

  return {
    staticKeys: [...staticKeys],
    dynamicKeys: [...dynamicKeys],
    rawText,
    usesDictionary,
  };
}

/** Compare recorded accesses against the dictionary; returns human-readable problems. */
export function dictionaryProblems(
  dictionary: DictionaryShape,
  scans: ReadonlyArray<{ file: string; scan: SourceScan }>,
): DictionaryProblem[] {
  const known = new Set([...dictionary.leaves, ...dictionary.nodes]);
  const allowedDynamic = new Set<string>(dictionary.dynamicKeys);
  const problems: DictionaryProblem[] = [];

  for (const { file, scan } of scans) {
    for (const key of scan.staticKeys) {
      if (!known.has(key)) problems.push({ file, key, reason: 'missing' });
    }
    for (const key of scan.dynamicKeys) {
      if (!allowedDynamic.has(key)) {
        problems.push({ file, key, reason: 'dynamic-not-registered' });
      } else if (!known.has(key)) {
        problems.push({ file, key, reason: 'dynamic-unknown' });
      }
    }
  }

  return problems;
}

/**
 * Leaves never reached by a static access or covered by a registered dynamic root.
 * This is a warning list: some strings are reached through the dynamic tables.
 */
export function unusedLeaves(
  dictionary: DictionaryShape,
  scans: ReadonlyArray<{ scan: SourceScan }>,
): string[] {
  const used = new Set<string>();
  const markSubtree = (prefix: string): void => {
    for (const leaf of dictionary.leaves) {
      if (leaf === prefix || leaf.startsWith(`${prefix}.`)) used.add(leaf);
    }
  };
  for (const { scan } of scans) {
    for (const key of scan.staticKeys) {
      if (dictionary.nodes.includes(key)) markSubtree(key);
      else used.add(key);
    }
    for (const key of scan.dynamicKeys) markSubtree(key);
  }
  return dictionary.leaves.filter((leaf) => !used.has(leaf));
}
