module.exports = {
  apps: [
    {
      name: 'miftahussahifa-api',
      script: 'node_modules/tsx/dist/cli.mjs',
      args: 'index.ts',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '450M',
      restart_delay: 3000,
      env: {
        NODE_ENV: 'production',
        PORT: 5800,
      },
    },
  ],
};
