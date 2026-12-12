import React, { useMemo } from 'react';
import SyntaxHighlighter from 'react-syntax-highlighter/dist/esm/prism-light';
import { vscDarkPlus, prism } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { useVSCodeTheme } from '../hooks/useVSCodeTheme';

// Register only the languages we actually need (instead of bundling all ~300)
import tsx from 'refractor/tsx';
import typescript from 'refractor/typescript';
import javascript from 'refractor/javascript';
import python from 'refractor/python';
import json from 'refractor/json';
import bash from 'refractor/bash';
import css from 'refractor/css';
import markdown from 'refractor/markdown';

SyntaxHighlighter.registerLanguage('tsx', tsx);
SyntaxHighlighter.registerLanguage('typescript', typescript);
SyntaxHighlighter.registerLanguage('javascript', javascript);
SyntaxHighlighter.registerLanguage('python', python);
SyntaxHighlighter.registerLanguage('json', json);
SyntaxHighlighter.registerLanguage('bash', bash);
SyntaxHighlighter.registerLanguage('css', css);
SyntaxHighlighter.registerLanguage('markdown', markdown);

const DEFAULT_STYLE: React.CSSProperties = {
    margin: 0,
    padding: '12px',
    fontSize: 'var(--vscode-editor-font-size, 12px)',
    fontFamily: 'var(--vscode-editor-font-family, monospace)',
    lineHeight: '1.5',
    borderRadius: '0 0 4px 4px',
    background: 'var(--vscode-editor-background)',
    border: '1px solid var(--vscode-panel-border)',
};

/** Map common VS Code languageIds to Prism language names */
export function mapLanguage(lang: string): string {
    const map: Record<string, string> = {
        typescriptreact: 'tsx',
        javascriptreact: 'jsx',
        shellscript: 'bash',
        plaintext: 'text',
    };
    return map[lang] || lang;
}

interface HighlightedCodeProps {
    content: string;
    lang: string;
    customStyle?: React.CSSProperties;
}

export const HighlightedCode = React.memo<HighlightedCodeProps>(({ content, lang, customStyle }) => {
    const isLight = useVSCodeTheme();
    const syntaxStyle = useMemo(() => (isLight ? prism : vscDarkPlus), [isLight]);
    const mergedStyle = useMemo(
        () => (customStyle ? { ...DEFAULT_STYLE, ...customStyle } : DEFAULT_STYLE),
        [customStyle],
    );

    return (
        <SyntaxHighlighter
            language={lang}
            style={syntaxStyle}
            customStyle={mergedStyle}
            wrapLongLines
        >
            {content}
        </SyntaxHighlighter>
    );
});
HighlightedCode.displayName = 'HighlightedCode';
