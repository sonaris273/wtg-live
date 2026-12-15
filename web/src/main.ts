import './styles/app.css';
import { A, start } from './ui/app';
import { applyStaticTexts } from './ui/i18n-dom';
import { init as initCall, ROLE } from './call/call';
import { initOfferPanel } from './offer/panel';

applyStaticTexts();
initCall(A);
// The seller's offer panel exists only on the presenter's page (deviation 26).
if (ROLE === 'host') initOfferPanel();
start();
