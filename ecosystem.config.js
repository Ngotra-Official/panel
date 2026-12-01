/*
 * pm2 process file for the Loopix panel.
 *
 * The important bits are the supervisor settings: if the process exits for any
 * reason, or the in-process watchdog trips because the event loop stalled,
 * pm2 brings it straight back instead of leaving a dead port behind.
 *
 *   pm2 start ecosystem.config.js --update-env
 *   pm2 save
 *   pm2 startup
 *
 * Port and host are intentionally NOT set here: server.js reads them from
 * .env, and a value here would win over the file.
 */
module.exports = {
  apps: [
    {
      name: 'loopix',
      script: 'server.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 1000,
      min_uptime: '10s',
      restart_delay: 2000,
      exp_backoff_restart_delay: 200,
      max_memory_restart: '350M',
      kill_timeout: 5000,
      env: {
        NODE_ENV: 'production'
      }
    }
  ]
};
