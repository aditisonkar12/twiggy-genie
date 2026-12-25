import { loadRootEnvFile } from '@twiggy/config';
import type { NextConfig } from 'next';

// Like every service, the web server reads the repository-root .env (values
// already in the environment win). Only server code reads these variables;
// nothing is exposed to the browser (no NEXT_PUBLIC_ variables are used).
loadRootEnvFile();

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(self)' },
        ],
      },
    ];
  },
};

export default nextConfig;
