import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router';
import './assets/main.css';
import { installErrorCapture } from './services/capture';
import { seedInitialErrors } from './services/seeder';

const app = createApp(App);

app.use(createPinia());
app.use(router);

async function bootstrap(): Promise<void> {
  try {
    // Capture real runtime errors from the very first app code onward, so
    // even bootstrap failures surface in the tracker instead of only the
    // browser console.
    installErrorCapture();
    await router.isReady();
    await seedInitialErrors();
  } catch (error) {
    console.error('[tracker] bootstrap failed', error);
  } finally {
    app.mount('#app');
  }
}

void bootstrap();