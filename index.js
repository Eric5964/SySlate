import 'react-native-gesture-handler';
import './polyfill';
import { registerRootComponent } from 'expo';
import App from './src/App';
import { PlaybackService } from './src/services/PlaybackService';
import { installGlobalErrorLogger, logCrash } from './src/utils/crashLog';

// Importing App starts the debug log capture; install the global handler before
// rendering so startup exceptions are persisted too.
installGlobalErrorLogger();
registerRootComponent(App);
// Starts the playback service (remote-control / lock-screen listeners) once, at launch.
// Registering synchronously, before the app renders, means a Siri or remote command cannot arrive before its listener exists.
Promise.resolve(PlaybackService()).catch((e) => { logCrash('PlaybackService failed to start', e); });
