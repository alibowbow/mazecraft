import { PanelRightClose, PanelRightOpen } from 'lucide-react'

const KEY = 'mazecraft:studio-panel-folded'

/** Whether the side panel was left folded away; shared by both studios. */
export function readFolded(): boolean {
  try { return localStorage.getItem(KEY) === '1' } catch { return false }
}

export function writeFolded(folded: boolean): void {
  try { localStorage.setItem(KEY, folded ? '1' : '0') } catch { /* Storage may be disabled. */ }
}

/** In the panel's heading: folds it away, and the scene takes its place. */
export function FoldButton({ onFold }: { onFold: () => void }) {
  return <button className="ws-fold ws-icon" aria-label="메뉴 접기" title="메뉴 접기" onClick={onFold}><PanelRightClose size={19} /></button>
}

/** A tab at the edge of the scene that brings the panel back. */
export function UnfoldButton({ onUnfold }: { onUnfold: () => void }) {
  return <button className="ws-unfold" aria-label="메뉴 펼치기" title="메뉴 펼치기" onClick={onUnfold}><PanelRightOpen size={19} /><span>메뉴</span></button>
}
