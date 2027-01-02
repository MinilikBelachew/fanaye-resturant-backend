import {
  BadGatewayException,
  HttpStatus,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { v2 as cloudinary, UploadApiResponse } from 'cloudinary';
import { FileRepository } from '../../persistence/file.repository';
import { FileType } from '../../../domain/file';
import { AllConfigType } from '../../../../config/config.type';

@Injectable()
export class FilesCloudinaryService {
  constructor(
    private readonly configService: ConfigService<AllConfigType>,
    private readonly fileRepository: FileRepository,
  ) {
    cloudinary.config({
      cloud_name: this.configService.get('file.cloudinaryCloudName', {
        infer: true,
      }),
      api_key: this.configService.get('file.cloudinaryApiKey', {
        infer: true,
      }),
      api_secret: this.configService.get('file.cloudinaryApiSecret', {
        infer: true,
      }),
    });
  }

  async create(file: Express.Multer.File): Promise<{ file: FileType }> {
    if (!file) {
      throw new UnprocessableEntityException({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        errors: {
          file: 'selectFile',
        },
      });
    }

    const uploadResult = await new Promise<UploadApiResponse>(
      (resolve, reject) => {
        const toUploadException = (error: unknown) => {
          if (error instanceof Error) return error;
          const record =
            typeof error === 'object' && error !== null
              ? (error as { message?: unknown; http_code?: unknown })
              : null;
          const msg =
            typeof record?.message === 'string' && record.message.trim()
              ? record.message.trim()
              : 'Cloud upload provider rejected the file.';
          const code = Number(record?.http_code);
          if (Number.isFinite(code) && code >= 400 && code < 500) {
            return new UnprocessableEntityException({
              status: HttpStatus.UNPROCESSABLE_ENTITY,
              message: msg,
              errors: { file: msg },
            });
          }
          return new BadGatewayException(
            `Cloudinary upload failed: ${msg}`,
          );
        };

        const uploadStream = cloudinary.uploader.upload_stream(
          {
            folder: 'restaurant',
            resource_type: 'auto',
          },
          (error, result) => {
            if (error) return reject(toUploadException(error));
            if (!result) {
              return reject(
                new BadGatewayException(
                  'Cloudinary upload returned empty response',
                ),
              );
            }
            resolve(result);
          },
        );
        uploadStream.on('error', (streamErr) => {
          reject(toUploadException(streamErr));
        });
        uploadStream.end(file.buffer);
      },
    );

    return {
      file: await this.fileRepository.create({
        path: uploadResult.secure_url,
      }),
    };
  }
}
