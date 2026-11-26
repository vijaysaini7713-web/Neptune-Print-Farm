import {defineConfig} from "vite";import react from "@vitejs/plugin-react";
// FARM_API points the dev UI at another farm server (e.g. a test instance); default is the local farm
export default defineConfig({plugins:[react()],server:{proxy:{"/api":process.env.FARM_API||"http://localhost:3080"}}});
