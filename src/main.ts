import 'dotenv/config';
import {
  ClassSerializerInterceptor,
  ValidationPipe,
  VersioningType,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory, Reflector } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { useContainer } from 'class-validator';
import { json, urlencoded } from 'express';
import helmet from 'helmet';
import { AppModule } from './app.module';
import validationOptions from './utils/validation-options';
import { AllConfigType } from './config/config.type';
import { ResolvePromisesInterceptor } from './utils/serializer.interceptor';
import { RedisIoAdapter } from './realtime/redis-io.adapter';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  useContainer(app.select(AppModule), { fallbackOnErrors: true });
  const configService = app.get(ConfigService<AllConfigType>);
  const isProd =
    configService.get('app.nodeEnv', { infer: true }) === 'production';

  const trustProxyRaw = process.env.TRUST_PROXY?.trim();
  const expressApp = app.getHttpAdapter().getInstance();
  if (typeof expressApp?.set === 'function') {
    if (trustProxyRaw) {
      const parsed = Number(trustProxyRaw);
      expressApp.set(
        'trust proxy',
        Number.isFinite(parsed)
          ? parsed
          : trustProxyRaw.split(',').map((entry) => entry.trim()),
      );
    } else {
      expressApp.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
    }
  }

  const redisIoAdapter = new RedisIoAdapter(app);
  await redisIoAdapter.connectToRedis();
  app.useWebSocketAdapter(redisIoAdapter);

  app.use(json({ limit: '25mb' }));
  app.use(urlencoded({ extended: true, limit: '25mb' }));

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  const frontendDomain =
    configService.get('app.frontendDomain', { infer: true }) ||
    'http://localhost:3000';
  const origins = frontendDomain
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin && origin !== '*');
  const siteRootDomain = (
    configService.get('app.siteRootDomain', { infer: true }) || ''
  )
    .trim()
    .toLowerCase();

  if (frontendDomain.includes('*')) {
    // Never combine wildcard CORS with credentialed cookies.
    console.warn(
      '[cors] FRONTEND_DOMAIN contains "*"; ignoring wildcard when credentials are enabled. Using allowlist only.',
    );
  }

  const isPrivateLanOrigin = (requestOrigin: string): boolean => {
    try {
      const { protocol, hostname } = new URL(requestOrigin);
      if (protocol !== 'http:' && protocol !== 'https:') return false;
      if (
        hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname.endsWith('.local')
      ) {
        return true;
      }
      if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
      if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
      if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const isTenantSiteOrigin = (requestOrigin: string): boolean => {
    if (!siteRootDomain) return false;
    try {
      const { hostname } = new URL(requestOrigin);
      const host = hostname.toLowerCase();
      return host === siteRootDomain || host.endsWith(`.${siteRootDomain}`);
    } catch {
      return false;
    }
  };

  app.enableCors({
    origin: (requestOrigin, callback) => {
      if (
        !requestOrigin ||
        origins.includes(requestOrigin) ||
        isPrivateLanOrigin(requestOrigin) ||
        isTenantSiteOrigin(requestOrigin)
      ) {
        callback(null, true);
      } else {
        callback(new Error(`Origin ${requestOrigin} not allowed by CORS`), false);
      }
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
  });

  app.enableShutdownHooks();
  app.setGlobalPrefix(
    configService.getOrThrow('app.apiPrefix', { infer: true }),
    {
      exclude: ['/'],
    },
  );
  app.enableVersioning({
    type: VersioningType.URI,
  });
  app.useGlobalPipes(new ValidationPipe(validationOptions));
  app.useGlobalInterceptors(
    // ResolvePromisesInterceptor is used to resolve promises in responses because class-transformer can't do it
    // https://github.com/typestack/class-transformer/issues/549
    new ResolvePromisesInterceptor(),
    new ClassSerializerInterceptor(app.get(Reflector)),
  );

  if (!isProd) {
    const options = new DocumentBuilder()
      .setTitle('API')
      .setDescription('API docs')
      .setVersion('1.0')
      .addBearerAuth()
      .addGlobalParameters({
        in: 'header',
        required: false,
        name: process.env.APP_HEADER_LANGUAGE || 'x-custom-lang',
        schema: {
          example: 'en',
        },
      })
      .build();

    const document = SwaggerModule.createDocument(app, options);
    SwaggerModule.setup('docs', app, document);
  }

  await app.listen(configService.getOrThrow('app.port', { infer: true }));
}
void bootstrap();
