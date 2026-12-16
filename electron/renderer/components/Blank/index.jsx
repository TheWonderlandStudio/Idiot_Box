import React, { useState, useMemo, useRef, useEffect } from "react";
import { Actions } from "flexlayout-react";
import { Search, X } from "lucide-react";
import "./blank.css";

// ── App icons (full-colour artwork for the App Drawer) ─────────────────────
const A = {
  browser: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-br-rim" x1="6" y1="4" x2="42" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F8FAFC" />
          <stop offset="100%" stopColor="#94A3B8" />
        </linearGradient>
        <radialGradient id="g-br-face" cx="35%" cy="30%" r="70%">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="55%" stopColor="#0284C7" />
          <stop offset="100%" stopColor="#1E3A8A" />
        </radialGradient>
      </defs>
      <circle cx="24" cy="24" r="21" fill="url(#g-br-rim)" />
      <circle cx="24" cy="24" r="18" fill="url(#g-br-face)" />
      <circle cx="24" cy="24" r="15" stroke="rgba(255,255,255,0.28)" strokeWidth="1.2" strokeDasharray="2 3.2" />
      <g transform="rotate(38 24 24)">
        <polygon points="24,10 28,24 24,24" fill="#FB7185" />
        <polygon points="24,10 20,24 24,24" fill="#EF4444" />
        <polygon points="24,38 28,24 24,24" fill="#E2E8F0" />
        <polygon points="24,38 20,24 24,24" fill="#FFFFFF" />
      </g>
      <circle cx="24" cy="24" r="2.2" fill="#0F172A" />
    </svg>
  ),
  aiAgent: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-ai-bg" x1="4" y1="4" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6366F1" />
          <stop offset="50%" stopColor="#A855F7" />
          <stop offset="100%" stopColor="#EC4899" />
        </linearGradient>
        <linearGradient id="g-ai-spark" x1="12" y1="10" x2="34" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#E0E7FF" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="40" height="40" rx="12" fill="url(#g-ai-bg)" />
      <path d="M21 10L24.5 19.5L34 23L24.5 26.5L21 36L17.5 26.5L8 23L17.5 19.5L21 10Z" fill="url(#g-ai-spark)" />
      <path d="M34.5 26L36.2 30.8L41 32.5L36.2 34.2L34.5 39L32.8 34.2L28 32.5L32.8 30.8L34.5 26Z" fill="#FDF4FF" fillOpacity="0.92" />
      <circle cx="34.5" cy="14" r="2.2" fill="#FFFFFF" fillOpacity="0.75" />
    </svg>
  ),
  git: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-git-bg" x1="8" y1="6" x2="40" y2="42" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FB923C" />
          <stop offset="55%" stopColor="#F05032" />
          <stop offset="100%" stopColor="#B91C1C" />
        </linearGradient>
      </defs>
      <rect x="10.5" y="10.5" width="27" height="27" rx="5.5" transform="rotate(45 24 24)" fill="url(#g-git-bg)" />
      <path d="M18 13l6 6v13" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" />
      <path d="M24 21l6.5 6.5" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" />
      <circle cx="24" cy="19" r="3.2" fill="#FFFFFF" />
      <circle cx="24" cy="32" r="3.2" fill="#FFFFFF" />
      <circle cx="30.5" cy="27.5" r="3.2" fill="#FFFFFF" />
    </svg>
  ),
  android: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-and-bg" x1="4" y1="4" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4ADE80" />
          <stop offset="55%" stopColor="#22C55E" />
          <stop offset="100%" stopColor="#15803D" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="40" height="40" rx="12" fill="url(#g-and-bg)" />
      <rect x="13.5" y="8.5" width="21" height="31" rx="4" stroke="#FFFFFF" strokeWidth="2.4" fill="rgba(15, 23, 42, 0.16)" />
      <path d="M19.5 20.5l-2.1-3.2M28.5 20.5l2.1-3.2" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M17 27.5a7 7 0 0 1 14 0v2H17v-2z" fill="#FFFFFF" />
      <circle cx="21" cy="25.2" r="1.2" fill="#15803D" />
      <circle cx="27" cy="25.2" r="1.2" fill="#15803D" />
      <rect x="20.5" y="34.5" width="7" height="1.8" rx="0.9" fill="#FFFFFF" fillOpacity="0.85" />
    </svg>
  ),
  project: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-pe-back" x1="6" y1="8" x2="42" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F59E0B" />
          <stop offset="100%" stopColor="#B45309" />
        </linearGradient>
        <linearGradient id="g-pe-front" x1="6" y1="16" x2="42" y2="42" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FDE047" />
          <stop offset="100%" stopColor="#F59E0B" />
        </linearGradient>
      </defs>
      <path d="M5 12a4 4 0 0 1 4-4h9.5l3.5 4H39a4 4 0 0 1 4 4v20a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4V12z" fill="url(#g-pe-back)" />
      <rect x="10" y="13" width="28" height="10" rx="2.5" fill="#38BDF8" />
      <rect x="13" y="15.5" width="22" height="10" rx="2.5" fill="#F8FAFC" />
      <path d="M5 19a3.5 3.5 0 0 1 3.5-3.5h31A3.5 3.5 0 0 1 43 19v17a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4V19z" fill="url(#g-pe-front)" />
      <rect x="11" y="25" width="14" height="2.4" rx="1.2" fill="rgba(120,53,15,0.35)" />
      <rect x="11" y="29.5" width="9" height="2.4" rx="1.2" fill="rgba(120,53,15,0.25)" />
    </svg>
  ),
  canvas: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-cv-bg" x1="4" y1="4" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FDF2F8" />
          <stop offset="100%" stopColor="#EDE9FE" />
        </linearGradient>
        <linearGradient id="g-cv-card1" x1="10" y1="10" x2="26" y2="26" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F43F5E" />
          <stop offset="100%" stopColor="#EC4899" />
        </linearGradient>
        <linearGradient id="g-cv-card2" x1="22" y1="22" x2="38" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6366F1" />
          <stop offset="100%" stopColor="#3B82F6" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="40" height="40" rx="12" fill="url(#g-cv-bg)" />
      <rect x="9" y="10" width="16" height="14" rx="3.5" fill="url(#g-cv-card1)" />
      <rect x="23" y="24" width="16" height="14" rx="3.5" fill="url(#g-cv-card2)" />
      <path d="M25 17c5 0 6 4 6 7" stroke="#8B5CF6" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="25" cy="17" r="2.2" fill="#FFFFFF" stroke="#EC4899" strokeWidth="1.5" />
      <circle cx="31" cy="24" r="2.2" fill="#FFFFFF" stroke="#6366F1" strokeWidth="1.5" />
      <path d="M12 28l3.2 10.5 2.8-3.8 4.6-1-10.6-5.7z" fill="#0F172A" stroke="#FFFFFF" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  ),
  extensions: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-ex-1" x1="6" y1="16" x2="24" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#22D3EE" />
          <stop offset="100%" stopColor="#0284C7" />
        </linearGradient>
        <linearGradient id="g-ex-2" x1="24" y1="6" x2="42" y2="24" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#A5F3FC" />
          <stop offset="100%" stopColor="#06B6D4" />
        </linearGradient>
      </defs>
      <rect x="7" y="23" width="16" height="16" rx="3.5" fill="url(#g-ex-1)" />
      <rect x="24" y="23" width="16" height="16" rx="3.5" fill="#0E7490" />
      <rect x="7" y="6" width="16" height="16" rx="3.5" fill="#0891B2" />
      <rect x="27" y="5" width="15" height="15" rx="3.5" transform="rotate(8 34.5 12.5)" fill="url(#g-ex-2)" />
      <circle cx="15" cy="31" r="2.5" fill="rgba(255,255,255,0.4)" />
    </svg>
  ),
  terminal: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-tm-rim" x1="4" y1="4" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E2E8F0" />
          <stop offset="50%" stopColor="#94A3B8" />
          <stop offset="100%" stopColor="#475569" />
        </linearGradient>
        <linearGradient id="g-tm-scr" x1="8" y1="8" x2="40" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1E293B" />
          <stop offset="100%" stopColor="#020617" />
        </linearGradient>
        <linearGradient id="g-tm-prompt" x1="11" y1="16" x2="24" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4ADE80" />
          <stop offset="100%" stopColor="#10B981" />
        </linearGradient>
      </defs>
      <rect x="4" y="5" width="40" height="38" rx="10" fill="url(#g-tm-rim)" />
      <rect x="7" y="8" width="34" height="32" rx="7" fill="url(#g-tm-scr)" />
      <path d="M13 17l7.5 6-7.5 6" stroke="url(#g-tm-prompt)" strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="23" y="27" width="11" height="3.4" rx="1.4" fill="#A7F3D0" />
      <path d="M7 15a7 7 0 0 1 7-7h20a7 7 0 0 1 7 7v4L7 27V15z" fill="rgba(255,255,255,0.05)" />
    </svg>
  ),
  openPencil: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-op-bg" x1="4" y1="4" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFF1F2" />
          <stop offset="100%" stopColor="#FFE4E6" />
        </linearGradient>
        <linearGradient id="g-op-body" x1="12" y1="36" x2="36" y2="12" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E11D48" />
          <stop offset="100%" stopColor="#FB7185" />
        </linearGradient>
      </defs>
      <rect x="3" y="3" width="42" height="42" rx="12" fill="url(#g-op-bg)" />
      <path d="M12 36l3-9.5L31.5 10l6.5 6.5L21.5 33 12 36z" fill="url(#g-op-body)" />
      <path d="M31.5 10l3.5-3.5a2.8 2.8 0 0 1 4 0l2.5 2.5a2.8 2.8 0 0 1 0 4L38 16.5 31.5 10z" fill="#F59E0B" />
      <path d="M12 36l1.8-5.5 3.7 3.7L12 36z" fill="#1E293B" />
      <circle cx="12" cy="36" r="2.2" fill="#3B82F6" />
    </svg>
  ),
  desktop: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-de-scr" x1="6" y1="8" x2="42" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#60A5FA" />
          <stop offset="100%" stopColor="#1D4ED8" />
        </linearGradient>
      </defs>
      <path d="M19 35h10l2 6H17l2-6z" fill="#94A3B8" />
      <rect x="14" y="40" width="20" height="2.6" rx="1.3" fill="#CBD5E1" />
      <rect x="4" y="7" width="40" height="28" rx="4.5" fill="#1E293B" stroke="#64748B" strokeWidth="1.4" />
      <rect x="7" y="10" width="34" height="21" rx="2.2" fill="url(#g-de-scr)" />
      <rect x="12" y="13.5" width="24" height="14" rx="2" fill="rgba(255,255,255,0.9)" />
      <rect x="12" y="13.5" width="24" height="4" rx="2" fill="#E2E8F0" />
      <circle cx="15" cy="15.5" r="0.9" fill="#EF4444" />
      <circle cx="18" cy="15.5" r="0.9" fill="#F59E0B" />
    </svg>
  ),
  componentPreview: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-cp-top" x1="12" y1="6" x2="36" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E879F9" />
          <stop offset="100%" stopColor="#A855F7" />
        </linearGradient>
      </defs>
      <polygon points="24,6 41,15.5 24,25 7,15.5" fill="url(#g-cp-top)" />
      <polygon points="7,15.5 24,25 24,42 7,32.5" fill="#7E22CE" />
      <polygon points="41,15.5 24,25 24,42 41,32.5" fill="#581C87" />
      <polygon points="24,11 32,15.5 24,20 16,15.5" fill="#FFFFFF" fillOpacity="0.85" />
    </svg>
  ),
  runDebug: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-rd-play" x1="8" y1="8" x2="34" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#A3E635" />
          <stop offset="100%" stopColor="#16A34A" />
        </linearGradient>
      </defs>
      <rect x="3" y="3" width="42" height="42" rx="12" fill="#141E17" stroke="rgba(132,204,22,0.35)" strokeWidth="1.2" />
      <path d="M13 11.5a2 2 0 0 1 3-1.7l20 12.5a2 2 0 0 1 0 3.4l-20 12.5a2 2 0 0 1-3-1.7V11.5z" fill="url(#g-rd-play)" />
      <circle cx="34" cy="34" r="8.5" fill="#F43F5E" stroke="#141E17" strokeWidth="2" />
      <circle cx="34" cy="34" r="3.2" fill="#FFFFFF" />
    </svg>
  ),
  community: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-cm-1" x1="6" y1="8" x2="32" y2="34" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2DD4BF" />
          <stop offset="100%" stopColor="#0D9488" />
        </linearGradient>
        <linearGradient id="g-cm-2" x1="20" y1="16" x2="44" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#0284C7" />
        </linearGradient>
      </defs>
      <path d="M8 14a6 6 0 0 1 6-6h15a6 6 0 0 1 6 6v10a6 6 0 0 1-6 6H17l-6 5v-5.5A6 6 0 0 1 8 24V14z" fill="url(#g-cm-1)" />
      <path d="M21 21a5 5 0 0 1 5-5h11a5 5 0 0 1 5 5v8a5 5 0 0 1-5 5h-2v4.5L30 34h-4a5 5 0 0 1-5-5v-8z" fill="url(#g-cm-2)" fillOpacity="0.92" />
      <circle cx="27" cy="25" r="1.6" fill="#FFFFFF" />
      <circle cx="32" cy="25" r="1.6" fill="#FFFFFF" />
      <circle cx="37" cy="25" r="1.6" fill="#FFFFFF" />
    </svg>
  ),
  mediaViewer: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-mv-back" x1="8" y1="6" x2="40" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#6366F1" />
        </linearGradient>
        <linearGradient id="g-mv-bg" x1="6" y1="10" x2="42" y2="42" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FB7185" />
          <stop offset="50%" stopColor="#D946EF" />
          <stop offset="100%" stopColor="#7C3AED" />
        </linearGradient>
      </defs>
      <rect x="8" y="6" width="32" height="28" rx="7" transform="rotate(-7 24 20)" fill="url(#g-mv-back)" />
      <rect x="5" y="10" width="38" height="31" rx="8.5" fill="url(#g-mv-bg)" />
      <circle cx="15.5" cy="19.5" r="3.2" fill="#FEF08A" />
      <path d="M5 33l10-9.5 7 6.5 6.5-6.5L43 34v-1 0a8.5 8.5 0 0 1-8.5 8h-21A8.5 8.5 0 0 1 5 33z" fill="rgba(15,23,42,0.45)" />
      <circle cx="24" cy="25.5" r="8" fill="rgba(255,255,255,0.24)" stroke="rgba(255,255,255,0.65)" strokeWidth="1.3" />
      <polygon points="22,22 28.5,25.5 22,29" fill="#FFFFFF" />
    </svg>
  ),
  testExplorer: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-te-bg" x1="4" y1="4" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#065F46" />
          <stop offset="100%" stopColor="#0F172A" />
        </linearGradient>
        <linearGradient id="g-te-liq" x1="14" y1="24" x2="34" y2="39" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#34D399" />
          <stop offset="100%" stopColor="#059669" />
        </linearGradient>
      </defs>
      <rect x="3" y="3" width="42" height="42" rx="12" fill="url(#g-te-bg)" stroke="rgba(52,211,153,0.35)" strokeWidth="1.2" />
      <path d="M18 10h12" stroke="#A7F3D0" strokeWidth="2.6" strokeLinecap="round" />
      <path d="M20 10v9.5L11.5 34.2A3.2 3.2 0 0 0 14.3 39h19.4a3.2 3.2 0 0 0 2.8-4.8L28 19.5V10" fill="rgba(255,255,255,0.12)" stroke="#E2E8F0" strokeWidth="2" />
      <path d="M14.5 29h19l2.4 4.8a2.2 2.2 0 0 1-2 3.2H14.1a2.2 2.2 0 0 1-2-3.2L14.5 29z" fill="url(#g-te-liq)" />
      <path d="M20 32l2.8 2.8 5.5-5.5" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  localHistory: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-lh-bg" x1="6" y1="4" x2="42" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6366F1" />
          <stop offset="100%" stopColor="#312E81" />
        </linearGradient>
      </defs>
      <circle cx="24" cy="24" r="20" fill="url(#g-lh-bg)" />
      <path d="M12.5 18A13 13 0 1 1 13 31" stroke="#E0E7FF" strokeWidth="3" strokeLinecap="round" />
      <polygon points="9,12 10.5,21 17.5,16.5" fill="#E0E7FF" />
      <path d="M24 15.5V24l6 3.5" stroke="#FDE047" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="24" cy="24" r="2.2" fill="#FFFFFF" />
    </svg>
  ),
  problems: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-pr-bg" x1="10" y1="8" x2="38" y2="42" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FB7185" />
          <stop offset="50%" stopColor="#EF4444" />
          <stop offset="100%" stopColor="#B91C1C" />
        </linearGradient>
      </defs>
      <path d="M21 8.5a3.5 3.5 0 0 1 6 0l15 26a3.5 3.5 0 0 1-3 5.2H9a3.5 3.5 0 0 1-3-5.2l15-26z" fill="url(#g-pr-bg)" />
      <rect x="22" y="18" width="4" height="11" rx="2" fill="#FFFFFF" />
      <circle cx="24" cy="33.5" r="2.3" fill="#FFFFFF" />
    </svg>
  ),
  output: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-out-bg" x1="6" y1="4" x2="42" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#475569" />
          <stop offset="100%" stopColor="#1E293B" />
        </linearGradient>
      </defs>
      <path d="M10 6h19l11 11v25a3.5 3.5 0 0 1-3.5 3.5h-26.5A3.5 3.5 0 0 1 6.5 42V9.5A3.5 3.5 0 0 1 10 6z" fill="url(#g-out-bg)" stroke="#64748B" strokeWidth="1.2" />
      <path d="M29 6v8.5a2.5 2.5 0 0 0 2.5 2.5H40" fill="#94A3B8" />
      <rect x="13" y="21" width="16" height="3" rx="1.5" fill="#38BDF8" />
      <rect x="13" y="27.5" width="21" height="3" rx="1.5" fill="#34D399" />
      <rect x="13" y="34" width="12" height="3" rx="1.5" fill="#FBBF24" />
    </svg>
  ),
  debugger: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-db-bg" x1="6" y1="4" x2="42" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FB7185" />
          <stop offset="55%" stopColor="#E11D48" />
          <stop offset="100%" stopColor="#881337" />
        </linearGradient>
      </defs>
      <circle cx="24" cy="24" r="20" fill="url(#g-db-bg)" />
      <circle cx="24" cy="24" r="15.5" stroke="rgba(255,255,255,0.22)" strokeWidth="1.5" />
      <path d="M18.5 12.5l3 3.5M29.5 12.5l-3 3.5M11.5 23.5h5M31.5 23.5h5M13 31.5l4-2M35 31.5l-4-2" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" />
      <rect x="16.5" y="15.5" width="15" height="19.5" rx="7.5" fill="#FFFFFF" />
      <path d="M16.5 21.5h15" stroke="#E11D48" strokeWidth="2.2" />
      <path d="M24 21.5v13.5" stroke="#E11D48" strokeWidth="2.2" />
    </svg>
  ),
  editor: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-ce-bg" x1="4" y1="4" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1E3A8A" />
          <stop offset="100%" stopColor="#0F172A" />
        </linearGradient>
      </defs>
      <rect x="3" y="3" width="42" height="42" rx="12" fill="url(#g-ce-bg)" stroke="rgba(59,130,246,0.45)" strokeWidth="1.2" />
      <path d="M17.5 16L9.5 24l8 8" stroke="#38BDF8" strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M30.5 16l8 8-8 8" stroke="#60A5FA" strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M26.5 13.5l-5 21" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" />
    </svg>
  ),
  ports: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="g-pt-bg" x1="4" y1="4" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FACC15" />
          <stop offset="55%" stopColor="#F59E0B" />
          <stop offset="100%" stopColor="#D97706" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="40" height="40" rx="12" fill="url(#g-pt-bg)" />
      <rect x="11" y="13" width="26" height="22" rx="5.5" fill="#1E293B" />
      <rect x="15.5" y="17.5" width="17" height="9" rx="2" fill="#0F172A" />
      <path d="M18.5 17.5v4.5M22.2 17.5v4.5M25.8 17.5v4.5M29.5 17.5v4.5" stroke="#FACC15" strokeWidth="2" strokeLinecap="round" />
      <circle cx="17.5" cy="30.5" r="2.1" fill="#22C55E" />
      <circle cx="30.5" cy="30.5" r="2.1" fill="#38BDF8" />
    </svg>
  ),
  extension: (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <rect x="6" y="6" width="36" height="36" rx="11" fill="#3F3F46" />
      <path d="M19 15h4a2.5 2.5 0 0 1 5 0h1a2 2 0 0 1 2 2v4a2.5 2.5 0 0 1 0 5v4a2 2 0 0 1-2 2h-4a2.5 2.5 0 0 0-5 0h-1a2 2 0 0 1-2-2v-4a2.5 2.5 0 0 0 0-5v-4a2 2 0 0 1 2-2z" fill="#E4E4E7" />
    </svg>
  ),
};

const PANEL_TYPES = [
  {
    id: "browser",
    name: "Browser",
    component: "panel3",
    description: "Internal web browser and previewer",
    accent: "var(--code-blue)",
    category: "preview",
    icon: A.browser,
    config: { type: "browser", title: "Browser", url: "https://www.google.com" },
  },
  {
    id: "aiAgent",
    name: "AI Agent",
    component: "aiAgent",
    description: "OpenCode's native coding-agent web interface",
    accent: "var(--code-magenta)",
    category: "preview",
    icon: A.aiAgent,
    config: {},
  },
  {
    id: "git",
    name: "Git",
    component: "gitPanel",
    description: "Git status, diff and file changes",
    accent: "var(--code-orange)",
    category: "workspace",
    icon: A.git,
    config: {},
  },
  {
    id: "android",
    name: "Android Emulator",
    component: "androidEmulator",
    description: "Run Android apps — SDK auto-setup with live device screen",
    accent: "var(--success)",
    category: "preview",
    icon: A.android,
    config: {},
  },
  {
    id: "project",
    name: "Project Explorer",
    component: "projectPanel",
    description: "File tree and workspace file navigator",
    accent: "var(--text-secondary)",
    category: "workspace",
    icon: A.project,
    config: {},
  },
  {
    id: "canvas",
    name: "Canvas",
    component: "canvas",
    description: "Visual project map — every page & component as live preview cards",
    accent: "var(--teal)",
    category: "preview",
    icon: A.canvas,
    config: {},
  },
  {
    id: "extensions",
    name: "Extensions",
    component: "extensions",
    description: "Manage Chrome extensions loaded into the Browser panel",
    accent: "var(--code-blue)",
    category: "workspace",
    icon: A.extensions,
    config: {},
  },
  {
    id: "terminal",
    name: "Terminal",
    component: "terminal",
    description: "Integrated command line terminal shell",
    accent: "var(--teal)",
    category: "debug",
    icon: A.terminal,
    config: {},
  },
  {
    id: "openPencil",
    name: "OpenPencil",
    component: "openPencil",
    description: "Open-source design editor — .fig files, AI canvas, design-to-code",
    accent: "var(--code-magenta)",
    category: "preview",
    icon: A.openPencil,
    config: {},
  },
  {
    id: "desktop",
    name: "Desktop Emulator",
    component: "desktopEmulator",
    description: "Run desktop OSes via QEMU — create VMs, boot ISOs, live guest screen",
    accent: "var(--code-blue)",
    category: "preview",
    icon: A.desktop,
    config: {},
  },
  {
    id: "componentPreview",
    name: "Component Preview",
    component: "componentPreview",
    description: "Live interactive JSX / TSX React component preview",
    accent: "var(--teal)",
    category: "workspace",
    icon: A.componentPreview,
    config: {},
  },
  {
    id: "runDebug",
    name: "Run & Debug",
    component: "runDebug",
    description: "Run code with launch configs, runners & npm scripts",
    accent: "var(--success)",
    category: "debug",
    icon: A.runDebug,
    config: {},
  },
  {
    id: "community",
    name: "Community",
    component: "community",
    description: "Stars, contributors, issues, releases — get involved",
    accent: "var(--code-yellow)",
    category: "workspace",
    icon: A.community,
    config: {},
  },
  {
    id: "mediaViewer",
    name: "Media Viewer",
    component: "mediaViewer",
    description: "Preview images, videos, and media assets",
    accent: "var(--code-magenta)",
    category: "workspace",
    icon: A.mediaViewer,
    config: {},
  },
  {
    id: "testExplorer",
    name: "Test Explorer",
    component: "testExplorer",
    description: "Discover, run and debug Jest, Vitest, Mocha, node:test, pytest & unittest",
    accent: "var(--success)",
    category: "debug",
    icon: A.testExplorer,
    config: {},
  },
  {
    id: "localHistory",
    name: "Local History",
    component: "localHistory",
    description: "Browse and restore snapshots of the active file",
    accent: "var(--warn-gold)",
    category: "workspace",
    icon: A.localHistory,
    config: {},
  },
  {
    id: "problems",
    name: "Problems",
    component: "problems",
    description: "Errors and warnings from TypeScript and linter",
    accent: "var(--danger)",
    category: "debug",
    icon: A.problems,
    config: {},
  },
  {
    id: "output",
    name: "Output",
    component: "output",
    description: "App, Git, Updater & Live Server logs",
    accent: "var(--text-secondary)",
    category: "debug",
    icon: A.output,
    config: {},
  },
  {
    id: "debugger",
    name: "Debugger",
    component: "debugPanel",
    description: "Breakpoints, call stack, variables and watches for Node & Python",
    accent: "var(--danger)",
    category: "debug",
    icon: A.debugger,
    config: {},
  },
  {
    id: "editor",
    name: "Code Editor",
    component: "editor",
    description: "Code editor with syntax highlighting",
    accent: "var(--code-cyan)",
    category: "workspace",
    icon: A.editor,
    config: {},
  },
  {
    id: "ports",
    name: "Ports",
    component: "ports",
    description: "Forwarded ports & running dev servers",
    accent: "var(--warn-gold)",
    category: "debug",
    icon: A.ports,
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
      category: "extension",
      icon: A.extension,
      config: { extId: v.extId, viewType: v.viewType },
    })),
  ], [extViews]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = allTypes.filter((p) => {
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q)
      );
    });
    // Sort by usage — most-used first, original order breaks ties
    return [...list].sort(
      (a, b) => (readUsage()[b.component] || 0) - (readUsage()[a.component] || 0)
    );
  }, [query, allTypes]);

  // Arrow keys move the focus between tiles; Enter/Space opens the panel.
  const handleGridKeyDown = (e) => {
    const keys = ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"];
    if (!keys.includes(e.key) || !gridRef.current) return;
    const cards = [...gridRef.current.querySelectorAll(".app-tile")];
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
    <div className="ibx-drawer-root">
      <div className="drawer" role="dialog" aria-label="App Drawer">
        <div className="drawer-header">
          <div className="search-row">
            <Search size={15} className="search-icon" aria-hidden="true" />
            <input
              ref={searchRef}
              className="search-input"
              type="text"
              placeholder="Search apps… (e.g. terminal, git, browser)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  if (query) setQuery("");
                  else searchRef.current?.blur();
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  gridRef.current?.querySelector(".app-tile")?.focus();
                }
              }}
              spellCheck={false}
              aria-label="Search panels"
            />
            {query ? (
              <button
                className="search-clear"
                title="Clear search (Esc)"
                onClick={() => { setQuery(""); searchRef.current?.focus(); }}
              >
                <X size={13} />
              </button>
            ) : (
              <span className="kbd-hint" aria-hidden="true">Esc</span>
            )}
          </div>
        </div>

        <div className="drawer-body">
          {filtered.length === 0 ? (
            <div className="empty-state visible">
              No panels match “{query.trim()}”
            </div>
          ) : (
            <div className="app-grid" ref={gridRef} onKeyDown={handleGridKeyDown}>
              {filtered.map((panel) => (
                <button
                  key={panel.id}
                  type="button"
                  className="app-tile"
                  data-name={panel.id}
                  data-category={panel.category}
                  title={panel.name}
                  onClick={() => handleSelect(panel)}
                >
                  <span className="app-logo">{panel.icon}</span>
                  <span className="app-label">{panel.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default BlankPanel;
