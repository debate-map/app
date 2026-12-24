import katex from "katex";
import {Term, PreProcessLatex} from "dm_common";
import React, {useLayoutEffect, useMemo, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {TermPlaceholder} from "./NodeBox/TermPlaceholder.js";

// Neutralize KaTeX 0.9.0's `\href` command (which has an unsafe markup-escaping bug when rendered via innerHTML).
const KATEX_SAFE_MACROS = {"\\href": "\\@secondoftwo"};
const KATEX_HOISTED_STYLE_CLASSES = ["textbf", "textit", "textrm", "textsf", "texttt", "mathbf", "mtight"];

type NodeMathUI_Props = {
	text: string,
	onTermHover: (termIDs: string[], hovered: boolean)=>void,
	onTermClick: (termIDs: string[])=>void,
	termsToSearchFor: Term[],
};

type TermSlot = {
	id: number,
	container: HTMLSpanElement,
	termStr: string,
};

type MountedTermSlots = {
	html: string|n,
	slots: TermSlot[],
};

export const NodeMathUI = (props: NodeMathUI_Props)=>{
	const {text, onTermHover, onTermClick, termsToSearchFor} = props;
	const wrapperRef = useRef<HTMLSpanElement>(null);
	const nextSlotIdRef = useRef(0);
	const [mountedSlots, setMountedSlots] = useState<MountedTermSlots>({html: null, slots: []});

	const processedText = useMemo(()=>PreProcessLatex(text), [text]);
	const renderResult = useMemo(()=>{
		try {
			return {
				html: katex.renderToString(processedText, {displayMode: false, macros: KATEX_SAFE_MACROS}),
				error: null as string|n,
			};
		} catch (ex) {
			const message = ex instanceof Error ? ex.message : String(ex);
			return {
				html: null as string|n,
				error: message.startsWith("KaTeX parse error: ") ? message.replace(/^KaTeX/, "LaTeX") : message,
			};
		}
	}, [processedText]);

	useLayoutEffect(()=>{
		const dom = wrapperRef.current;
		if (!dom || renderResult.html == null) {
			if (dom) dom.innerHTML = "";
			setMountedSlots(prev=>(prev.html == null && prev.slots.length == 0 ? prev : {html: null, slots: []}));
			return;
		}

		dom.innerHTML = renderResult.html;

		// Strip `@term[...]` markers in the hidden MathML tree so screen readers / copy-paste see clean term text.
		for (const mtext of Array.from(dom.querySelectorAll(".katex-mathml mtext"))) {
			const textContent = mtext.textContent;
			if (textContent?.includes("@term[")) {
				mtext.textContent = textContent.replace(/@term\[(.+?)\]/g, "$1");
			}
		}

		const nextSlots: TermSlot[] = [];
		const termUIs = Array.from(dom.querySelectorAll(".katex-html .text")) as HTMLSpanElement[];
		for (const termUI of termUIs) {
			// Skip outer wrappers like `\textbf{\term{...}}` so only the innermost `.text` span hosts the portal.
			if (!dom.contains(termUI) || termUI.querySelector(".text") != null) continue;
			const termTextMatch = (termUI.textContent ?? "").match(/^@term\[(.+?)\]$/);
			if (!termTextMatch) continue; // if doesn't have marker, ignore

			const termStr = termTextMatch[1];
			// Preserve KaTeX inner font/size classes (eg. `\textbf`, `\texttt`, `\frac` `mtight`) before clearing children.
			for (const cls of KATEX_HOISTED_STYLE_CLASSES) {
				if (termUI.querySelector(`.${cls}`) != null) termUI.classList.add(cls);
			}
			// Clear the static KaTeX placeholder text so React's portal owns this container cleanly.
			termUI.textContent = "";
			nextSlotIdRef.current += 1;
			nextSlots.push({id: nextSlotIdRef.current, container: termUI, termStr});
		}
		setMountedSlots(prev=>(prev.html == renderResult.html && prev.slots.length == 0 && nextSlots.length == 0
			? prev
			: {html: renderResult.html, slots: nextSlots}));

		return ()=>{
			dom.innerHTML = "";
		};
	}, [renderResult.html]);

	if (renderResult.error != null) {
		return <span>{renderResult.error}</span>;
	}

	// Only render portals for the current HTML so stale portals unmount cleanly BEFORE `useLayoutEffect` replaces `dom.innerHTML`.
	const activeSlots = mountedSlots.html == renderResult.html ? mountedSlots.slots : [];

	return (
		<>
			<span ref={wrapperRef}/>
			{activeSlots.map(slot=>{
				// the only white-space allowed in term-forms is a space, so convert any other white-space character in UI into a space (latex renderer sometimes renders a no-break space)
				const termStr_asForm = slot.termStr.toLowerCase().replace(/\s/g, " ");
				const matchedTerms = termsToSearchFor.filter(a=>a.forms.some(form=>form.toLowerCase() == termStr_asForm));
				const termIDs = matchedTerms.map(a=>a.id);

				return createPortal(
					termIDs.length > 0 ? (
						<TermPlaceholder
							refText={slot.termStr}
							termIDs={termIDs}
							showKeyStart={false}
							useBasicTooltip={false}
							onHover={hovered=>onTermHover(termIDs, hovered)}
							onClick={()=>onTermClick(termIDs)}
						/>
					) : (
						<span className="mord">{`@term[${slot.termStr}]`}</span>
					),
					slot.container,
					String(slot.id),
				);
			})}
		</>
	);
};
