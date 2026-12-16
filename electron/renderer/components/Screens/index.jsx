import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Plus, Copy, Pencil, Trash2, ChevronLeft, ChevronRight } from "lucide-react";
import "./screens.css";

/**
 * Horizontal screen strip for the multi-screen workspace.
 * Screens sit side by side; the active one is highlighted.
 */
const ScreenBar = ({
  screens = [],
  activeId = null,
  dropTargetId = null,
  onSwitch,
  onCreate,
  onDuplicate,
  onDelete,
  onRename,
  onMove,
}) => {
  const [editingId, setEditingId] = useState(null);
  const [draft, setDraft] = useState("");
  const [menu, setMenu] = useState(null); // { id, x, y }
  const inputRef = useRef(null);

  useEffect(() => {
    if (editingId && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editingId]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  const startRename = (screen) => {
    setMenu(null);
    setEditingId(screen.id);
    setDraft(screen.name || "");
  };

  const commitRename = () => {
    if (!editingId) return;
    const name = draft.trim();
    if (name) onRename?.(editingId, name);
    setEditingId(null);
  };

  const index = screens.findIndex((s) => s.id === activeId);

  return (
    <div className="screen-bar" role="tablist" aria-label="Workspace screens">
      <button
        type="button"
        className="screen-bar__nav"
        title="Previous screen (Ctrl+Shift+Space)"
        aria-label="Previous screen"
        disabled={screens.length < 2}
        onClick={() => onSwitch?.(-1)}
      >
        <ChevronLeft size={14} />
      </button>

      <div className="screen-bar__tabs">
        {screens.map((screen, i) => {
          const active = screen.id === activeId;
          const editing = screen.id === editingId;
          return (
            <div
              key={screen.id}
              data-screen-id={screen.id}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              className={"screen-tab" + (active ? " is-active" : "") + (dropTargetId === screen.id && !active ? " is-drop-target" : "")}
              title={active ? `${screen.name} — screen ${i + 1} of ${screens.length}` : `${screen.name} — screen ${i + 1} of ${screens.length} · drop a tab here to move it`}
              onClick={() => onSwitch?.(screen.id)}
              onDoubleClick={() => startRename(screen)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ id: screen.id, x: e.clientX, y: e.clientY });
              }}
            >
              <span className="screen-tab__dot" aria-hidden="true" />
              {editing ? (
                <input
                  ref={inputRef}
                  className="screen-tab__input"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { e.preventDefault(); commitRename(); }
                    if (e.key === "Escape") { e.preventDefault(); setEditingId(null); }
                  }}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  aria-label="Screen name"
                  spellCheck={false}
                />
              ) : (
                <span className="screen-tab__name">{screen.name}</span>
              )}
            </div>
          );
        })}
      </div>

      <button
        type="button"
        className="screen-bar__nav"
        title="Next screen (Ctrl+Space)"
        aria-label="Next screen"
        disabled={screens.length < 2}
        onClick={() => onSwitch?.(1)}
      >
        <ChevronRight size={14} />
      </button>

      <button
        type="button"
        className={"screen-bar__add" + (dropTargetId === "__new__" ? " is-drop-target" : "")}
        data-screen-drop="new"
        title="New screen"
        aria-label="New screen"
        onClick={() => onCreate?.()}
      >
        <Plus size={14} />
      </button>

      <span className="screen-bar__count" aria-hidden="true">
        {screens.length > 1 ? `${index + 1}/${screens.length}` : ""}
      </span>

      {menu && createPortal(
        <div
          className="screen-menu"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(e) => e.stopPropagation()}
          role="menu"
        >
          <button role="menuitem" onClick={() => startRename(screens.find((s) => s.id === menu.id))}>
            <Pencil size={13} /> Rename
          </button>
          <button role="menuitem" onClick={() => { onDuplicate?.(menu.id); setMenu(null); }}>
            <Copy size={13} /> Duplicate
          </button>
          <button
            role="menuitem"
            onClick={() => { onMove?.(menu.id, -1); setMenu(null); }}
            disabled={screens.findIndex((s) => s.id === menu.id) === 0}
          >
            <ChevronLeft size={13} /> Move left
          </button>
          <button
            role="menuitem"
            onClick={() => { onMove?.(menu.id, 1); setMenu(null); }}
            disabled={screens.findIndex((s) => s.id === menu.id) === screens.length - 1}
          >
            <ChevronRight size={13} /> Move right
          </button>
          <div className="screen-menu__sep" />
          <button
            role="menuitem"
            className="screen-menu__danger"
            onClick={() => { onDelete?.(menu.id); setMenu(null); }}
            disabled={screens.length <= 1}
          >
            <Trash2 size={13} /> Delete
          </button>
        </div>,
        document.body
      )}
    </div>
  );
};

export default ScreenBar;
