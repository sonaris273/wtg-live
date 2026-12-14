import './styles/app.css';
import { A, start } from './ui/app';
import { applyStaticTexts } from './ui/i18n-dom';
import { init as initCall } from './call/call';

applyStaticTexts();
initCall(A);
start();
