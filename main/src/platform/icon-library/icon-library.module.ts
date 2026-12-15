import { Module } from '@nestjs/common';
import { DbModule } from '../../db/db.module';
import { UserModule } from '../../user/user.module';
import { IconLibraryController } from './icon-library.controller';
import { IconLibraryService } from './icon-library.service';

@Module({
  imports: [DbModule, UserModule],
  controllers: [IconLibraryController],
  providers: [IconLibraryService],
  exports: [IconLibraryService],
})
export class IconLibraryModule {}
