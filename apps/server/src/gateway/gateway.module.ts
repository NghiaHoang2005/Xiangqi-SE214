import { Module } from '@nestjs/common';
import { AuthModule } from '../modules/auth/auth.module';
import { RoomModule } from '../modules/room/room.module';
import { GameGateway } from './game.gateway';
import { MatchModule } from '../modules/match/match.module';
import { ClockModule } from '../modules/clock/clock.module';

@Module({ imports: [AuthModule, RoomModule, MatchModule, ClockModule], providers: [GameGateway] })
export class GatewayModule {}
