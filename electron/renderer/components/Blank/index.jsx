import React, { useState, useMemo, useRef, useEffect } from "react";
import { Actions } from "flexlayout-react";
import { Search, X } from "lucide-react";
import { OutputIcon } from "../Output/index.jsx";
import "./blank.css";

// ── Panel icons (line-art: the panel accent comes from currentColor;
// fixed brand fills (project/ports) are literals — artwork) ──────
const I = {
  canvas: (
    <svg width="24" height="24" viewBox="0 0 48 48" fill="none" strokeWidth="2" aria-hidden="true">
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M9.5 5.5h29c2.216 0 4 1.784 4 4v29c0 2.216-1.784 4-4 4h-29c-2.216 0-4-1.784-4-4v-29c0-2.216 1.784-4 4-4" />
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M28.512 32.887a3.1 3.1 0 0 1-1.553-.418 3.1 3.1 0 0 1-1.139-1.135" />
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="m42.329 15.67-3.103 5.373C37.82 23.48 36 25.687 34.012 27.675l-8.64 8.64c-.259.259-1.045-.195-.95-.549l3.162-11.801c.728-2.717 1.73-5.397 3.136-7.833l6.04-10.46" />
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="m42.174 8.546-4.93 8.539c-.416.72-1.33.964-2.05.549l-.207-.12a1.497 1.497 0 0 1-.55-2.05l5.475-9.482M5.873 12.603c6.006-1.33 15.533.682 15.751 6.888.185 5.237-9.363 7.232-9.616 11.586-.25 4.295 5.798 5.94 12.498 5.123" />
    </svg>
  ),
  terminal: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeLinecap="round">
        <path strokeLinejoin="round" d="M10 19h10.5" />
        <path d="M6.605 17.25V19m0-13.75V7" />
        <path strokeLinejoin="round" d="M9.686 8.923c-.2-.885-1.343-1.871-3.015-1.871-1.671 0-2.957 1.086-2.957 2.457 0 3.114 6.2 1.514 6.2 5.129 0 1.306-1.571 2.414-3.243 2.414-1.67 0-2.828-1.029-3.171-2.129" />
      </g>
    </svg>
  ),
  browser: (
    <svg width="24" height="24" viewBox="0 0 48 48" fill="none" strokeWidth="2" aria-hidden="true">
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M5.383 13.251c5.934-10.286 19.08-13.8 29.366-7.868s13.8 19.08 7.868 29.366c-5.934 10.286-19.08 13.8-29.366 7.868-10.286-5.934-13.8-19.08-7.868-29.366m7.868 29.366C8.091 39.683 6.286 33.12 9.22 27.96s9.496-6.965 14.657-4.031L24 24c5.16-2.934 6.965-9.496 4.031-14.656s-9.496-6.966-14.656-4.032l-.124.071M45.497 24c0 5.936-4.812 10.749-10.748 10.749S24 29.936 24 24" />
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M18.142 29.858c2.698 0 4.88 2.193 4.88 4.89s-2.182 4.891-4.88 4.891-4.89-2.193-4.89-4.89 2.192-4.891 4.89-4.891m-.494-21.981c2.698 0 4.89 2.193 4.89 4.89s-2.193 4.88-4.89 4.88-4.88-2.181-4.88-4.88 2.182-4.89 4.88-4.89M36.705 19.11c2.698 0 4.88 2.192 4.88 4.89s-2.182 4.89-4.88 4.89-4.89-2.192-4.89-4.89 2.192-4.89 4.89-4.89" />
    </svg>
  ),
  project: (
    <svg width="24" height="24" viewBox="0 0 16 16" aria-hidden="true">
      <path fill="var(--onboarding-blue)" d="m6.922 3.768-.644-.536A1 1 0 0 0 5.638 3H2a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1H7.562a1 1 0 0 1-.64-.232" />
      <path fill="var(--onboarding-blue-pale)" d="M13.677 10.436 16 12.67l-1.37 1.313-2.307-2.236v-.368l.974-.945zm.376-1.012-.4-.384-1.977 1.92v.788L9.353 14 8 12.672l2.306-2.237h.813l.322-.312-1.585-1.54H9.32L8.16 7.449 9.243 6.4l1.155 1.12v.524l1.605 1.536 1.097-1.064-.395-.404.535-.524h-1.098l-.268-.26L13.24 6l.272.263v1.065l.541-.529 1.353 1.313a1.11 1.11 0 0 1 0 1.592l-.813-.805Z" />
    </svg>
  ),
  editor: (
    <svg width="24" height="24" viewBox="0 0 32 32" aria-hidden="true">
      <path fill="currentColor" d="M29.992 19h-2v-7a5 5 0 0 0-5-5h-8.995V5h8.995a7 7 0 0 1 7 7zm-18 9h-3c-3.86 0-7-3.14-7-7v-5h2v5c0 2.757 2.243 5 5 5h3zm-2-14h-4c-1.103 0-2-.897-2-2v-2h2v2h4V2h2v10c0 1.103-.897 2-2 2M28.15 26l-2.58 2.58L26.98 30l4-4-4-4-1.42 1.41zm-11.34 0 2.58-2.58L17.98 22l-4 4 4 4 1.42-1.41zm5.17 5-1.915-.577L22.98 21l1.915.577z" />
    </svg>
  ),
  mediaViewer: (
    <svg width="24" height="24" viewBox="0 0 12 12" aria-hidden="true">
      <g fill="currentColor">
        <path d="M3.33 9.07c.1-.1.25-.1.35 0l2.59 2.59c-.29.2-.64.33-1.02.33h-3.5c-.38 0-.73-.12-1.02-.33l2.59-2.59z" />
        <path fillRule="evenodd" d="M7.34 0c.39 0 .78.16 1.06.44l2.16 2.16c.28.28.44.67.44 1.06V9.5c0 .83-.67 1.5-1.5 1.5H7.88c.07-.24.12-.49.12-.75V10h1.5c.28 0 .5-.22.5-.5V4H8c-.55 0-1-.45-1-1V1H3.5c-.28 0-.5.22-.5.5V4H2V1.5C2 .67 2.67 0 3.5 0zM8 3h1.54L8 1.46z" clipRule="evenodd" />
        <path fillRule="evenodd" d="M5.26 5c.97 0 1.75.78 1.75 1.75v3.5c0 .22-.05.43-.12.62l-2.5-2.5c-.48-.48-1.29-.48-1.77 0l-2.5 2.5c-.08-.2-.12-.4-.12-.62v-3.5C0 5.78.78 5 1.75 5zm-.01 1c-.41 0-.75.34-.75.75s.34.75.75.75.75-.34.75-.75S5.66 6 5.25 6" clipRule="evenodd" />
      </g>
    </svg>
  ),
  componentPreview: (
    <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="m21.41 12.09-3.91-1.74V5c0-.4-.23-.75-.59-.91l-4.5-2a.96.96 0 0 0-.81 0l-4.5 2c-.36.16-.59.52-.59.91v5.35L2.6 12.09c-.36.16-.59.52-.59.91v6c0 .4.23.75.59.91l4.5 2a.98.98 0 0 0 .82 0l4.09-1.82 4.09 1.82a.98.98 0 0 0 .82 0l4.5-2c.36-.16.59-.52.59-.91v-6c0-.4-.23-.75-.59-.91Zm-5.91-1.74L13 11.46V8.65l2.5-1.11zm-8 1.74.44.19 2.72 1.21L7.5 14.9l-3.16-1.41zm1 4.56 2.5-1.11v2.81l-2.5 1.11zm8-1.74-3.16-1.41 2.72-1.21.44-.19 3.16 1.4zM12 4.1l3.16 1.4L12 6.91 8.84 5.5zm5.5 15.37v-2.81l2.5-1.11v2.81z" />
    </svg>
  ),
  problems: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" d="M6.326 16.343a3.454 3.454 0 1 0 0-6.908 3.454 3.454 0 0 0 0 6.908m5.181 6.907a5.18 5.18 0 0 0-10.361 0m17.021-4.969a2.678 2.678 0 1 0 0-5.356 2.678 2.678 0 0 0 0 5.356m-.446-7.366h.893m-.447 0v2.009m2.999-.951.631.631m-.315-.316-1.421 1.421m2.793 1.447v.893m0-.446h-2.008m.951 2.998-.631.632m.316-.316-1.421-1.421m-1.447 2.794h-.893m.446 0v-2.009m-2.998.952-.632-.632m.316.316 1.42-1.421m-2.793-1.447v-.893m0 .447h2.009m-.952-2.999.632-.631m-.316.315 1.42 1.421M2.83 7.462 1.56 4.311l1.842.381-1.27-3.151m4.259 4.934.056-3.396 1.549 1.068L8.053.75m2.36 6.712L11.655 4.3l1.077 1.542 1.242-3.162" />
    </svg>
  ),
  git: (
    <svg width="24" height="24" viewBox="0 0 48 48" fill="none" strokeWidth="2" aria-hidden="true">
      <path fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M4.21 22.12a2.87 2.87 0 0 0 0 3.77L22.12 43.8a2.87 2.87 0 0 0 3.77 0l17.9-17.91a2.85 2.85 0 0 0 0-3.77L25.89 4.21a2.68 2.68 0 0 0-1.89-.7h0a2.66 2.66 0 0 0-1.88.71Zm22.12-4.27 3.82 3.82M17.4 8.92l4.27 4.27" />
      <circle cx="24" cy="32.41" r="3.3" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="24" cy="15.52" r="3.3" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="32.48" cy="24" r="3.3" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <path fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M24 29.11V18.82" />
    </svg>
  ),
  runDebug: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" strokeWidth="2" aria-hidden="true">
      <ellipse cx="12" cy="13.5" rx="5.5" ry="6" stroke="currentColor" />
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M12 7.5V4.5M9.5 5 12 7.5 14.5 5" />
      <path stroke="currentColor" strokeLinecap="round" d="M6.5 11H3M6.5 14.5H3M7 18l-3 1.5M17.5 11H21M17.5 14.5H21M17 18l3 1.5" />
      <path fill="currentColor" stroke="none" d="M10.8 11.3v4.4l3.7-2.2z" />
    </svg>
  ),
  ports: (
    <svg width="24" height="24" viewBox="0 0 32 32" aria-hidden="true">
      <path fill="var(--onboarding-yellow)" d="M27.5 5.5h-9.3l-2.1 4.2H4.4v16.8h25.2v-21Zm0 4.2h-8.2l1.1-2.1h7.1Z" />
      <path fill="var(--text-inverse)" d="M31.239 18.461H23.3a3.458 3.458 0 1 0-1.874 4.612 3.97 3.97 0 0 0 2.018-1.729h7.789a8.3 8.3 0 0 1 .006-2.883m-11.108 3.026a1.585 1.585 0 1 1 1.585-1.587 1.584 1.584 0 0 1-1.585 1.587" />
      <path fill="none" stroke="var(--text-inverse)" strokeMiterlimit="10" strokeWidth="2" d="M25.239 13.951a7.909 7.909 0 1 0 .772 10.965" />
    </svg>
  ),
  android: (
    <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M17.532 15.106a1.003 1.003 0 1 1 .001-2.007 1.003 1.003 0 0 1 0 2.007m-11.044 0a1.003 1.003 0 1 1 .001-2.007 1.003 1.003 0 0 1 0 2.007m11.4-6.018 2.006-3.459a.413.413 0 1 0-.721-.407l-2.027 3.5a12.2 12.2 0 0 0-5.13-1.108c-1.85 0-3.595.398-5.141 1.098l-2.027-3.5a.413.413 0 1 0-.72.407l1.995 3.458C2.696 10.947.345 14.417 0 18.523h24c-.334-4.096-2.675-7.565-6.112-9.435" />
    </svg>
),
  desktop: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <rect x="3" y="4" width="18" height="12" rx="1.5" />
      <path strokeLinecap="round" d="M9 20h6M12 16v4" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 8.5h3M7 11h5" />
    </svg>
  ),
  openPencil: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" strokeWidth="2" aria-hidden="true">
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M4.5 19.5l.9-3.6L16.7 4.6a2.05 2.05 0 0 1 2.9 2.9L8.1 18.6l-3.6.9z" />
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M14.5 6.5l3 3" />
    </svg>
  ),
  community: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="9" cy="8" r="3.5" />
        <path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5" />
        <circle cx="17.5" cy="9" r="2.5" />
        <path d="M16 15.2c2.9.3 4.9 1.9 5.5 4.8" />
      </g>
    </svg>
  ),
  extensions: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" strokeWidth="2" aria-hidden="true">
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M9.5 3.5h5a2 2 0 0 1 2 2V7h1.5a2 2 0 0 1 2 2v3H17v1.5a2 2 0 0 1-2 2H13.5V18a2 2 0 0 1-2 2h-3v-1.5a2 2 0 0 1-2-2V15H3V9.5a2 2 0 0 1 2-2H6.5V7a2 2 0 0 1 2-2h1z" />
      <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" d="M9.5 3.5v3M3.5 9.5h3M17.5 12.5H21" />
    </svg>
  ),
  aiAgent: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3.5 13.6 8a2 2 0 0 0 1.2 1.2L19.5 11l-4.7 1.8a2 2 0 0 0-1.2 1.2L12 18.5l-1.6-4.5a2 2 0 0 0-1.2-1.2L4.5 11l4.7-1.8A2 2 0 0 0 10.4 8z" />
        <path d="M18.5 3v3M20 4.5h-3M5.5 17.5v2.5M6.75 18.75h-2.5" />
      </g>
    </svg>
  ),
  debugger: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" strokeWidth="1.8" aria-hidden="true">
      <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        <ellipse cx="12" cy="13.5" rx="5.5" ry="6" />
        <path d="M12 7.5V4.5M9.5 5 12 7.5 14.5 5M6.5 11H3M6.5 14.5H3M7 18l-3 1.5M17.5 11H21M17.5 14.5H21M17 18l3 1.5" />
      </g>
      <path fill="currentColor" d="M10.8 11.3v4.4l3.7-2.2z" />
    </svg>
  ),
  testExplorer: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" strokeWidth="1.8" aria-hidden="true">
      <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        <path d="M9 3h6M10 3v5l-5 9.5A2.5 2.5 0 0 0 7.2 21h9.6a2.5 2.5 0 0 0 2.2-3.5L14 8V3" />
        <path d="M7.2 14h9.6M9.5 17.5h.01M13 17.5h1.5" />
      </g>
    </svg>
  ),
  localHistory: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" strokeWidth="1.8" aria-hidden="true">
      <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3.5 12a8.5 8.5 0 1 0 2.4-5.9L3 8.5" />
        <path d="M3 4v4.5h4.5M12 7.5V12l3 2" />
      </g>
    </svg>
  ),
};

const PANEL_TYPES = [
  {
    id: "aiAgent",
    name: "AI Agent",
    component: "aiAgent",
    description: "OpenCode's native coding-agent web interface",
    accent: "var(--code-magenta)",
    icon: I.aiAgent,
    config: {},
  },
  {
    id: "canvas",
    name: "Canvas",
    component: "canvas",
    description: "Visual project map — every page & component as live preview cards",
    accent: "var(--teal)",
    icon: I.canvas,
    config: {},
  },
  {
    id: "terminal",
    name: "Terminal",
    component: "terminal",
    description: "Integrated command line terminal shell",
    accent: "var(--teal)",
    icon: I.terminal,
    config: {},
  },
  {
    id: "browser",
    name: "Browser",
    component: "panel3",
    description: "Internal web browser and previewer",
    accent: "var(--code-blue)",
    icon: I.browser,
    config: { type: "browser", title: "Browser", url: "https://www.google.com" },
  },
  {
    id: "project",
    name: "Project Explorer",
    component: "projectPanel",
    description: "File tree and workspace file navigator",
    accent: "var(--text-secondary)",
    icon: I.project,
    config: {},
  },
  {
    id: "editor",
    name: "Code Editor",
    component: "editor",
    description: "Monaco code editor with syntax highlighting",
    accent: "var(--code-cyan)",
    icon: I.editor,
    config: {},
  },
  {
    id: "mediaViewer",
    name: "Media Viewer",
    component: "mediaViewer",
    description: "Preview images, videos, and media assets",
    accent: "var(--code-magenta)",
    icon: I.mediaViewer,
    config: {},
  },
  {
    id: "componentPreview",
    name: "Component Preview",
    component: "componentPreview",
    description: "Live interactive JSX / TSX React component preview",
    accent: "var(--teal)",
    icon: I.componentPreview,
    config: {},
  },
  {
    id: "openPencil",
    name: "OpenPencil",
    component: "openPencil",
    description: "Open-source design editor — .fig files, AI canvas, design-to-code",
    accent: "var(--code-magenta)",
    icon: I.openPencil,
    config: {},
  },
  {
    id: "problems",
    name: "Problems",
    component: "problems",
    description: "Errors and warnings from TypeScript and linter",
    accent: "var(--danger)",
    icon: I.problems,
    config: {},
  },
  {
    id: "output",
    name: "Output",
    component: "output",
    description: "App, Git, Updater & Live Server logs",
    accent: "var(--text-secondary)",
    icon: <OutputIcon size={24} />,
    config: {},
  },
  {
    id: "runDebug",
    name: "Run & Debug",
    component: "runDebug",
    description: "Run code with launch configs, runners & npm scripts",
    accent: "var(--success)",
    icon: I.runDebug,
    config: {},
  },
  {
    id: "debugger",
    name: "Debugger",
    component: "debugPanel",
    description: "Breakpoints, call stack, variables and watches for Node & Python",
    accent: "var(--danger)",
    icon: I.debugger,
    config: {},
  },
  {
    id: "testExplorer",
    name: "Test Explorer",
    component: "testExplorer",
    description: "Discover, run and debug Jest, Vitest, Mocha, node:test, pytest & unittest",
    accent: "var(--success)",
    icon: I.testExplorer,
    config: {},
  },
  {
    id: "localHistory",
    name: "Local History",
    component: "localHistory",
    description: "Browse and restore snapshots of the active file",
    accent: "var(--warn-gold)",
    icon: I.localHistory,
    config: {},
  },
  {
    id: "git",
    name: "Git",
    component: "gitPanel",
    description: "Git status, diff and file changes",
    accent: "var(--code-orange)",
    icon: I.git,
    config: {},
  },
  {
    id: "ports",
    name: "Ports",
    component: "ports",
    description: "Forwarded ports & running dev servers",
    accent: "var(--warn-gold)",
    icon: I.ports,
    config: {},
  },
  {
    id: "android",
    name: "Android Emulator",
    component: "androidEmulator",
    description: "Run Android apps — SDK auto-setup with live device screen",
    accent: "var(--success)",
    icon: I.android,
    config: {},
  },
  {
    id: "desktop",
    name: "Desktop Emulator",
    component: "desktopEmulator",
    description: "Run desktop OSes via QEMU — create VMs, boot ISOs, live guest screen",
    accent: "var(--code-blue)",
    icon: I.desktop,
    config: {},
  },
  {
    id: "community",
    name: "Community",
    component: "community",
    description: "Stars, contributors, issues, releases — get involved",
    accent: "var(--code-yellow)",
    icon: I.community,
    config: {},
  },
  {
    id: "extensions",
    name: "Extensions",
    component: "extensions",
    description: "Manage Chrome extensions loaded into the Browser panel",
    accent: "var(--code-blue)",
    icon: I.extensions,
    config: {},
  },
];

// ── Panel usage tracking: most-used panels first, least-used last in the picker ──
const USAGE_KEY = "ibx:panelUsage";

const readUsage = () => {
  try { return JSON.parse(localStorage.getItem(USAGE_KEY)) || {}; }
  catch { return {}; }
};

export const bumpPanelUsage = (component) => {
  if (!component) return;
  try {
    const usage = readUsage();
    usage[component] = (usage[component] || 0) + 1;
    localStorage.setItem(USAGE_KEY, JSON.stringify(usage));
  } catch {}
};

const BlankPanel = ({ nodeId, config }) => {
  const [query, setQuery] = useState("");
  const [usage] = useState(readUsage);
  const searchRef = useRef(null);
  const gridRef = useRef(null);

  // Extension views — live list from the host, shown as an "Extension" group in the picker
  const [extViews, setExtViews] = useState([]);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await window.electronAPI?.extViews?.();
        if (alive) setExtViews(Array.isArray(res) ? res : []);
      } catch { if (alive) setExtViews([]); }
    };
    load();
    const un = window.electronAPI?.onExtChanged?.(load);
    return () => { alive = false; try { un && un(); } catch {} };
  }, []);

  const allTypes = useMemo(() => [
    ...PANEL_TYPES,
    ...extViews.map((v) => ({
      id: `ext-${v.extId}-${v.viewType}`,
      name: v.title || v.viewType,
      component: "extView",
      description: `Extension view — ${v.extName}`,
      accent: "var(--code-magenta)",
      icon: I.extensions,
      config: { extId: v.extId, viewType: v.viewType },
    })),
  ], [extViews]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = !q
      ? allTypes
      : allTypes.filter((p) =>
          p.name.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q)
        );
    // Sort by usage — most-used first, original order breaks ties
    return [...list].sort(
      (a, b) => (usage[b.component] || 0) - (usage[a.component] || 0)
    );
  }, [query, usage, allTypes]);

  // Arrow keys move the focus between cards; Enter/Space opens the panel.
  const handleGridKeyDown = (e) => {
    const keys = ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"];
    if (!keys.includes(e.key) || !gridRef.current) return;
    const cards = [...gridRef.current.querySelectorAll(".bp-card")];
    const from = cards.indexOf(document.activeElement);
    if (from === -1) return;
    const cols = getComputedStyle(gridRef.current).gridTemplateColumns.split(" ").length || 1;
    const step =
      e.key === "ArrowRight" ? 1
      : e.key === "ArrowLeft" ? -1
      : e.key === "ArrowDown" ? cols
      : -cols;
    const next = cards[from + step];
    if (next) { e.preventDefault(); next.focus(); }
  };

  const handleSelect = (panelItem) => {
    bumpPanelUsage(panelItem.component);
    const m = window.__flexModel?.current;
    if (m && nodeId) {
      try {
        // Webview panels must stay in the main window (popout = app crash).
        const isWebview = panelItem.component === "panel3" || panelItem.component === "community"
          || panelItem.component === "openPencil" || panelItem.component === "aiAgent"
          || panelItem.config?.type === "browser";
        m.doAction(
          Actions.updateNodeAttributes(nodeId, {
            component: panelItem.component,
            name: panelItem.name,
            config: panelItem.config || {},
            ...(isWebview ? { enablePopout: false } : {}),
          })
        );
        // Flexlayout memoizes tab content and won't re-render it
        // for attribute-only changes — force a redraw so the new component mounts.
        // 0.11: use the Layout ref's redraw() (old getwindowsMap path is gone).
        try {
          window.__flexLayoutApi?.current?.redraw?.();
        } catch {}
        try {
          const map = m?.getLayouts?.() ?? m?.getwindowsMap?.();
          if (map) [...map.values()].forEach((lw) => { try { lw?.layout?.redraw?.("force"); } catch {} try { lw?.redraw?.("force"); } catch {} });
        } catch {}
      } catch (err) {
        console.error("Failed to set panel component:", err);
      }
    }
  };

  return (
    <div className="bp-root">
      <div className="bp-glow" aria-hidden="true" />
      <div className="bp-inner">
        <div className="bp-search">
          <Search size={15} className="bp-search__ico" />
          <input
            ref={searchRef}
            className="bp-search__input"
            type="text"
            placeholder="Search panels… (e.g. terminal, git, browser)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (query) setQuery("");
                else searchRef.current?.blur();
              }
              if (e.key === "ArrowDown") {
                e.preventDefault();
                gridRef.current?.querySelector(".bp-card")?.focus();
              }
            }}
            spellCheck={false}
            aria-label="Search panels"
          />
          {query ? (
            <button
              className="bp-search__clear"
              title="Clear search (Esc)"
              onClick={() => { setQuery(""); searchRef.current?.focus(); }}
            >
              <X size={13} />
            </button>
          ) : (
            <span className="bp-search__hint" aria-hidden="true">Esc</span>
          )}
        </div>

        {filtered.length === 0 ? (
          <div className="bp-empty">
            <div className="bp-empty__title">No panels match “{query.trim()}”</div>
            <div className="bp-empty__hint">Try another word, or clear the search.</div>
          </div>
        ) : (
        <>
        <div className="bp-count">
          {filtered.length} {filtered.length === 1 ? "panel" : "panels"}
        </div>
        <div className="bp-grid" ref={gridRef} onKeyDown={handleGridKeyDown}>
          {filtered.map((panel) => (
            <button
              key={panel.id}
              className="bp-card"
              style={{ "--bp-accent": panel.accent }}
              onClick={() => handleSelect(panel)}
            >
              <span className="bp-icon">{panel.icon}</span>
              <span className="bp-card__body">
                <span className="bp-name">{panel.name}</span>
                <span className="bp-desc">{panel.description}</span>
              </span>
            </button>
          ))}
        </div>
        </>
        )}
      </div>
    </div>
  );
};

export default BlankPanel;
