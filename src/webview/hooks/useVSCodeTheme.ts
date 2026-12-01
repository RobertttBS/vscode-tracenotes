import React, { createContext, useContext, useState, useEffect } from 'react';

const ThemeContext = createContext<boolean | undefined>(undefined);

function useBodyLightThemeObserver(enabled: boolean): boolean {
    const [isLight, setIsLight] = useState(() =>
        typeof document !== 'undefined' && document.body.classList.contains('vscode-light'),
    );

    useEffect(() => {
        if (!enabled || typeof document === 'undefined') { return; }
        const observer = new MutationObserver(() => {
            setIsLight(document.body.classList.contains('vscode-light'));
        });

        observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        return () => observer.disconnect();
    }, [enabled]);

    return isLight;
}

/** Provides VS Code light/dark theme state via a single shared MutationObserver on `document.body`. */
export const VSCodeThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const isLight = useBodyLightThemeObserver(true);
    return React.createElement(ThemeContext.Provider, { value: isLight }, children);
};

/** True when VS Code is using a light theme; reads from ThemeContext when available, or observes `document.body`. */
export function useVSCodeTheme(): boolean {
    const ctx = useContext(ThemeContext);
    const hasProvider = ctx !== undefined;
    const fallbackLight = useBodyLightThemeObserver(!hasProvider);
    return hasProvider ? ctx : fallbackLight;
}
