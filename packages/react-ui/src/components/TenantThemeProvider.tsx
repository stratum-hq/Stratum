import React, { useId } from "react";

export interface TenantBranding {
  /**
   * A CSS color. A value containing `;`, braces, `@`, `<`, backslashes, quotes,
   * a comment or `url(` is ignored.
   */
  primaryColor?: string;
  logoUrl?: string;
  companyName?: string;
  /**
   * CSS declarations applied to this provider's subtree, for example
   * `"color: red; font-weight: 600;"`. Only plain declarations are accepted:
   * a value containing braces, `@`, `<`, backslashes, quotes or `url(` is
   * ignored, so it cannot add rules outside the subtree or load resources.
   */
  customCss?: string;
}

export interface TenantThemeProviderProps {
  branding: TenantBranding;
  children: React.ReactNode;
  className?: string;
}

/**
 * Characters and functions that would let customCss leave its declaration
 * block (braces, at-rules, a closing </style>), smuggle those in through CSS
 * escapes or strings, or fetch from another origin (url(), image-set() and
 * friends all need url() or a quoted string).
 */
const UNSAFE_CUSTOM_CSS = /[{}@<\\"']|url\s*\(/i;

function safeCustomCss(customCss: string | undefined): string | null {
  if (!customCss) return null;
  if (UNSAFE_CUSTOM_CSS.test(customCss)) {
    console.warn(
      "[stratum] TenantThemeProvider ignored customCss: only plain CSS declarations are allowed " +
        "(no braces, at-rules, backslashes, quotes or url()).",
    );
    return null;
  }
  return customCss;
}

/**
 * The server renderer writes custom properties into the style attribute as
 * they are, so a value must not end its declaration and start another one.
 */
const UNSAFE_COLOR = /[;{}@<\\"']|\/\*|url\s*\(/i;

/** A quoted CSS string, with every character that could end it as a hex escape. */
function cssString(value: string): string {
  // eslint-disable-next-line no-control-regex
  return `"${value.replace(/[\u0000-\u001f"\\<>]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}"`;
}

export function TenantThemeProvider({
  branding,
  children,
  className,
}: TenantThemeProviderProps) {
  const scopeId = useId().replace(/:/g, "").toLowerCase();
  const dataAttr = `data-stratum-theme-${scopeId}`;

  const cssVars: React.CSSProperties & Record<string, string> = {};
  if (branding.primaryColor && !UNSAFE_COLOR.test(branding.primaryColor)) {
    cssVars["--stratum-accent"] = branding.primaryColor;
  }
  if (branding.logoUrl) {
    cssVars["--stratum-logo-url"] = `url(${cssString(branding.logoUrl)})`;
  }
  if (branding.companyName) {
    cssVars["--stratum-company-name"] = cssString(branding.companyName);
  }

  const scopeSelector = `[${dataAttr}]`;
  const customCss = safeCustomCss(branding.customCss);

  return (
    <div
      className={`stratum-tenant-theme-provider ${className || ""}`}
      style={cssVars}
      {...{ [dataAttr]: "" }}
    >
      {customCss && (
        <style>{`${scopeSelector} { ${customCss} }`}</style>
      )}
      {children}
    </div>
  );
}
