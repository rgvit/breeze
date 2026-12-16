import { coreRequest, FALLBACK_API_BASE_URL } from '../api';
import { scopedViewerFetch } from './scopedFetch';
import { getServerUrl } from '../serverConfig';
import { currentSessionGeneration } from '../sessionGeneration';
import { DesktopSessionBroker } from './broker';

export function createNativeDesktopBroker(onTerminated: (reason: string) => void): DesktopSessionBroker {
  return new DesktopSessionBroker({
    coreRequest,
    serverUrl: async () => (await getServerUrl()) || FALLBACK_API_BASE_URL,
    generation: currentSessionGeneration,
    request: scopedViewerFetch,
    onTerminated,
  });
}
