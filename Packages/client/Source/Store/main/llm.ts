import {observable} from "mobx";
import {ignore} from "mobx-sync";
import {O, RunInAction} from "web-vcore";
import {LLM_DIRECT_PRESETS, LLMDirectProviderPreset, LLMProviderMode, LLMServerStatus, LLMSession} from "Utils/LLM/LLMTypes.js";

export class LLMState {
	// Persisted user preferences (non-sensitive; API key stays outside MobX in localStorage)
	@O accessor providerMode = LLMProviderMode.server;
	@O accessor serverModel = "";
	@O accessor directPreset = LLMDirectProviderPreset.openrouter;
	@O accessor directBaseURL = LLM_DIRECT_PRESETS[LLMDirectProviderPreset.openrouter].baseURL;
	@O accessor directModel = LLM_DIRECT_PRESETS[LLMDirectProviderPreset.openrouter].defaultModel;
	@O accessor customPanelWidth: number|n = null;
	@O accessor followSelectedNode = true;
	@O accessor showSettings = false;

	// Ephemeral session state (not persisted via mobx-sync)
	@O @ignore accessor pinnedTargetPath: string|n = null;
	@O @ignore accessor serverStatus: LLMServerStatus|n = null;
	@O @ignore accessor sessions = observable.map<string, LLMSession>();

	private key(mapID: string, targetPath: string) {
		return `${mapID}::${targetPath}`;
	}

	GetSession(mapID: string, targetPath: string): LLMSession | undefined {
		return this.sessions.get(this.key(mapID, targetPath));
	}

	EnsureSession(mapID: string, targetPath: string): LLMSession {
		const k = this.key(mapID, targetPath);
		let session = this.sessions.get(k);
		if (!session) {
			session = observable({messages: [], sets: [], activeSetIndex: 0, isGenerating: false, error: null});
			this.sessions.set(k, session);
		}
		return session;
	}

	ApplyDirectPreset(preset: LLMDirectProviderPreset) {
		RunInAction("LLMState.ApplyDirectPreset", ()=>{
			this.directPreset = preset;
			const info = LLM_DIRECT_PRESETS[preset];
			this.directBaseURL = info.baseURL;
			this.directModel = info.defaultModel;
		});
	}
}