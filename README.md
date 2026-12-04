# MLOps Command Center — React + Vite

Requires Node.js 22+, DSH Desktop with mlops-pipeline-plugin installed, and Python supported by the plugin. Extract into D:\test_harness\test_v4 (or update server/.env for a different root). Stop old backend processes before starting. Keep existing workspace data and credentials; do not overwrite your customized server/.env without backing it up.

## Run
Double-click START.cmd, or use two CMD terminals:

Backend: `cd /d D:\test_harness\test_v4\server`, `npm.cmd ci`, `npm.cmd run build`, `npm.cmd start`.

Frontend: `cd /d D:\test_harness\test_v4\web`, `npm.cmd install`, `npm.cmd run dev`.

Open http://127.0.0.1:5173. Backend health is http://127.0.0.1:3001/api/health. Vite proxies /api including SSE to port 3001. The backend root is not the React UI.

## Usage
Create a workspace, optionally consent to bootstrap core/full dependencies. Configure credentials in the workspace .env or root .env according to plugin documentation. Use Data > Sync Drive. DSH sandbox rights must still permit writing to incoming. Backend is carried forward from the previous package; no claim of resolving Windows ACL. Approval and training still use existing plugin/DSH flows. Local demo only, not public production hosting.

## FE-only replacement
Replace web/ with the supplied web directory and run npm.cmd install then npm.cmd run dev. Keep your existing BE on port 3001. React uses existing backend endpoints. Vite index.html is only the entry mount for React.
